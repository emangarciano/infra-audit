import { parseGroupedNumber } from '../public/grouped-number.js';
import { RequestError } from './database.js';
import { addCalendarDays, amount, date, id, oneOf, requireRevision, text } from './domain.js';

const types = ['extension', 'suspension', 'resume', 'variation'];
const dateLabels = { suspension: 'Suspension date', resume: 'Resumption date' };
const millisecondsPerDay = 86_400_000;

function extensionDays(value, minimum) {
  const days = parseGroupedNumber(value, { whole: true });
  if (days === undefined || Number(days) < minimum || Number(days) > 2147483647) {
    const range = minimum ? 'a positive whole number' : 'a non-negative whole number';
    throw new RequestError(400, `Enter extension days as ${range} up to 2,147,483,647.`);
  }
  return Number(days);
}

function amendmentValues(body) {
  const type = oneOf(body.type, types, 'Amendment type');
  const isResumption = type === 'resume';
  const orderNumber = isResumption ? null : text(body.order_number, 'Order number', 200, true);
  const dateLabel = dateLabels[type] ?? 'Order date';
  const orderDate = date(body.order_date, dateLabel);
  if (!orderDate) throw new RequestError(400, `${dateLabel} is required.`);
  const addsDays = type === 'extension' || type === 'variation';
  const changesAmount = type === 'variation';
  if ((!addsDays && Object.hasOwn(body, 'extension_days')) ||
      (!changesAmount && Object.hasOwn(body, 'revised_contract_amount')) ||
      (isResumption && (Object.hasOwn(body, 'order_number') || Object.hasOwn(body, 'request_letter_date'))) ||
      (!isResumption && Object.hasOwn(body, 'suspension_id'))) {
    throw new RequestError(400, 'Unexpected field for this amendment type.');
  }
  const days = addsDays ? extensionDays(body.extension_days, type === 'extension' ? 1 : 0) : null;
  const revisedAmount = changesAmount ? amount(body.revised_contract_amount, 'Revised contract amount') : null;
  if (changesAmount && revisedAmount === null) throw new RequestError(400, 'Revised contract amount is required.');
  const suspensionId = isResumption ? id(body.suspension_id, 'Suspension order') : null;
  const requestLetterDate = date(body.request_letter_date, 'Request letter date');
  return { type, orderNumber, orderDate, days, revisedAmount, suspensionId, requestLetterDate };
}

const duplicateOrder = () => new RequestError(409, 'This project already has an amendment of this type with that order number.');

// Serialize amendment writes so a suspension cannot change while a resumption is linking to it.
async function lockProject(client, projectId) {
  const project = await client.query('SELECT id FROM projects WHERE id = $1 FOR NO KEY UPDATE', [projectId]);
  if (!project.rowCount) throw new RequestError(404, 'Project not found.');
}

async function validateSuspensionLink(client, projectId, suspensionId, orderDate, amendmentId = null) {
  const { rows: [suspension] } = await client.query(`
    SELECT s.order_date::text, r.id AS resumption_id
    FROM amendments s LEFT JOIN amendments r ON r.suspension_id = s.id
    WHERE s.project_id = $1 AND s.id = $2 AND s.type = 'suspension'
  `, [projectId, suspensionId]);
  if (!suspension || suspensionId === amendmentId) {
    throw new RequestError(400, 'Select a suspension order from this project.');
  }
  if (suspension.order_date > orderDate) {
    throw new RequestError(400, 'The resumption date must be on or after the suspension date.');
  }
  if (suspension.resumption_id !== null && suspension.resumption_id !== amendmentId) {
    throw new RequestError(409, 'This suspension order already has a linked resumption.');
  }
}

export async function createAmendment(client, user, projectId, body, transactionId = null) {
  const { type, orderNumber, orderDate, days, revisedAmount, suspensionId, requestLetterDate } = amendmentValues(body);
  await lockProject(client, projectId);
  if (suspensionId !== null) await validateSuspensionLink(client, projectId, suspensionId, orderDate);
  const saved = await client.query(`
    INSERT INTO amendments (project_id, type, order_number, order_date, extension_days,
                            revised_contract_amount, suspension_id, recorded_by, request_letter_date, transaction_id)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
    ON CONFLICT (project_id, type, lower(order_number)) DO NOTHING
    RETURNING id
  `, [projectId, type, orderNumber, orderDate, days, revisedAmount, suspensionId, user.id, requestLetterDate, transactionId]);
  if (!saved.rowCount) throw duplicateOrder();
}

export async function updateAmendment(client, projectId, amendmentId, body) {
  const { type, orderNumber, orderDate, days, revisedAmount, suspensionId, requestLetterDate } = amendmentValues(body);
  await lockProject(client, projectId);
  const { rows: [current] } = await client.query(`
    SELECT a.revision, a.request_letter_date::text, r.order_date::text AS resumption_date
    FROM amendments a LEFT JOIN amendments r ON r.suspension_id = a.id
    WHERE a.project_id = $1 AND a.id = $2
  `, [projectId, amendmentId]);
  if (!current) throw new RequestError(404, 'Amendment not found.');
  requireRevision(current.revision, body.revision);
  if (current.resumption_date !== null && (type !== 'suspension' || orderDate > current.resumption_date)) {
    throw new RequestError(409, 'Keep the linked suspension order dated on or before its resumption.');
  }
  if (suspensionId !== null) await validateSuspensionLink(client, projectId, suspensionId, orderDate, amendmentId);
  const letterDate = type === 'resume' || Object.hasOwn(body, 'request_letter_date')
    ? requestLetterDate : current.request_letter_date;
  try {
    // Retain previously recorded numbers on legacy resumptions.
    await client.query(`
      UPDATE amendments
      SET type = $3,
          order_number = CASE WHEN type = 'resume' AND $3 = 'resume' THEN order_number ELSE $4 END,
          order_date = $5, extension_days = $6,
          revised_contract_amount = $7, suspension_id = $8, request_letter_date = $9, revision = revision + 1
      WHERE project_id = $1 AND id = $2
    `, [projectId, amendmentId, type, orderNumber, orderDate, days, revisedAmount, suspensionId, letterDate]);
  } catch (error) {
    if (error.constraint === 'amendment_order_number') throw duplicateOrder();
    throw error;
  }
}

function amountDelta(before, after) {
  if (before == null) return null;
  const delta = BigInt(after.replace('.', '')) - BigInt(before.replace('.', ''));
  const digits = (delta < 0n ? -delta : delta).toString().padStart(3, '0');
  return `${delta < 0n ? '-' : ''}${digits.slice(0, -2)}.${digits.slice(-2)}`;
}

function summarizeAmendments(originalAmount, schedule, orders) {
  const result = {
    original_contract_amount: originalAmount,
    revised_contract_amount: originalAmount,
    commencement_date: schedule.ntp_received_date,
    original_deadline: schedule.deadline,
    extensions: [],
    suspensions: [],
    resumptions: [],
    variation_orders: [],
  };
  let addedDays = 0;
  const suspensions = new Map(orders.filter(({ type }) => type === 'suspension').map((order) => [order.id, order]));
  for (const order of orders) {
    switch (order.type) {
      case 'extension':
        result.extensions.push(order);
        addedDays += order.extension_days;
        break;
      case 'suspension':
        result.suspensions.push(order);
        break;
      case 'resume': {
        const suspension = suspensions.get(order.suspension_id);
        const suspendedDays = suspension
          ? (Date.parse(order.order_date) - Date.parse(suspension.order_date)) / millisecondsPerDay
          : null;
        result.resumptions.push({
          ...order, suspension_order_number: suspension?.order_number ?? null, suspended_days: suspendedDays,
        });
        break;
      }
      case 'variation':
        result.variation_orders.push({
          ...order,
          contract_amount_delta: amountDelta(result.revised_contract_amount, order.revised_contract_amount),
        });
        result.revised_contract_amount = order.revised_contract_amount;
        addedDays += order.extension_days;
        break;
    }
  }
  return { ...result, revised_deadline: addCalendarDays(schedule.deadline, addedDays) };
}

export async function readContractDetails(client, project, schedule) {
  const { rows } = await client.query(`
    SELECT id, revision, type, CASE WHEN type <> 'resume' THEN order_number END AS order_number,
           order_date::text, request_letter_date::text, extension_days, revised_contract_amount, suspension_id
    FROM amendments WHERE project_id = $1 ORDER BY order_date, id
  `, [project.id]);
  return summarizeAmendments(project.contract_amount, schedule, rows);
}

export async function readTransactionAmendments(client, transactionId) {
  const { rows } = await client.query(`
    SELECT a.type, CASE WHEN a.type <> 'resume' THEN a.order_number END AS order_number,
           a.order_date::text, s.order_number AS suspension_order_number
    FROM amendments a LEFT JOIN amendments s ON s.id = a.suspension_id
    WHERE a.transaction_id = $1 ORDER BY a.order_date, a.id
  `, [transactionId]);
  return rows;
}
