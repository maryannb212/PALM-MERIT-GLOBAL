import { query, getClient } from '../config/db.js';
import { createNotification } from '../models/notificationModel.js';
import { sendTermiiSMS } from '../utils/termiiService.js';
import {
  evaluateClearanceRestrictions,
  createClearanceRestrictionError,
  notifyClearanceRestriction
} from '../services/clearancePolicyService.js';

const parseDefaultIdFromReference = (reference) => {
  if (!reference) return null;
  const parts = reference.split('@@');
  if (parts[0] === 'PM-DFT' && parts.length >= 3) return parts[1];
  return null;
};

/**
 * Settle any outstanding penalties (defaults) for a user before applying credit.
 * Returns the remaining amount after applying to penalties.
 *
 * When targetDefaultId is provided, only that specific default is settled.
 * Otherwise all unresolved defaults are settled oldest-first.
 *
 * @param {object} client - Database client with transaction
 * @param {string} userId - User identifier
 * @param {number} amount - Incoming payment amount to apply
 * @param {string} paymentReference - Reference of the source payment
 * @param {string|null} planId - Optional plan ID filter (bulk per-plan clear)
 * @param {string|null} targetDefaultId - Optional specific default to settle (per-default pay)
 * @returns {Promise<number>} Remaining amount after penalties settled
 */
const settleOutstandingPenalties = async (client, userId, amount, paymentReference, planId = null, targetDefaultId = null) => {
  if (amount <= 0) return 0;

  let queryStr, params;
  if (targetDefaultId) {
    // Per-default: settle only the specified default
    queryStr = `
      SELECT id, penalty_amount, plan_id
      FROM defaults
      WHERE user_id = $1 AND resolved = FALSE AND id = $2
      ORDER BY missed_date ASC
      FOR UPDATE
    `;
    params = [userId, targetDefaultId];
  } else if (planId) {
    // Per-plan: settle all unresolved defaults for this plan
    queryStr = `
      SELECT id, penalty_amount, plan_id
      FROM defaults
      WHERE user_id = $1 AND resolved = FALSE AND plan_id = $2
      ORDER BY missed_date ASC
      FOR UPDATE
    `;
    params = [userId, planId];
  } else {
    // Bulk clear: settle ALL unresolved defaults
    queryStr = `
      SELECT id, penalty_amount, plan_id
      FROM defaults
      WHERE user_id = $1 AND resolved = FALSE
      ORDER BY missed_date ASC
      FOR UPDATE
    `;
    params = [userId];
  }
  const { rows: defaults } = await client.query(queryStr, params);

  let remaining = Math.floor(amount);

  for (const d of defaults) {
    if (remaining <= 0) break;
    const penalty = Math.floor(parseFloat(d.penalty_amount));
    if (remaining >= penalty) {
      // Fully settle this default
      await client.query(`UPDATE defaults SET resolved = TRUE, resolved_at = CURRENT_TIMESTAMP WHERE id = $1`, [d.id]);

      const settlementRef = `${paymentReference}-STL-${d.id.slice(0, 8)}`;

      // Record settlement transaction
      await client.query(
        `INSERT INTO transactions (user_id, plan_id, type, amount, status, reference, payment_provider)
         VALUES ($1, NULL, 'penalty_settlement', $2, 'completed', $3, 'system') RETURNING *`,
        [userId, penalty, settlementRef]
      );

      // Ledger entry for settlement
      await client.query(
        `INSERT INTO wallet_transactions (user_id, type, amount, reference, description)
         VALUES ($1, 'debit', $2, $3, $4)`,
        [userId, penalty, settlementRef, `Penalty settlement from payment ${paymentReference}`]
      );

      // Notify user
      await createNotification(
        userId,
        'ALERT',
        'Penalty Settled',
        `A penalty of ₦${penalty.toLocaleString()} has been fully settled with your recent payment.`
      ).catch(() => {});

      // Send SMS (optional, ignore errors)
      try { await sendTermiiSMS(userId, `Your penalty of ₦${penalty.toLocaleString()} was settled.`); } catch (e) {}

      remaining -= penalty;
    } else {
      // Partially settle this default
      const settlementRef = `${paymentReference}-STL-${d.id.slice(0, 8)}`;
      const newPenalty = Math.floor(penalty - remaining);
      await client.query(`UPDATE defaults SET penalty_amount = $1 WHERE id = $2`, [newPenalty, d.id]);

      // Ledger entry for partial settlement
      await client.query(
        `INSERT INTO wallet_transactions (user_id, type, amount, reference, description)
         VALUES ($1, 'debit', $2, $3, $4)`,
        [userId, remaining, paymentReference, `Partial penalty settlement from payment ${paymentReference}`]
      );

      // Notify user of partial settlement
      await createNotification(
        userId,
        'ALERT',
        'Penalty Partially Settled',
        `A penalty of ₦${penalty.toLocaleString()} was partially settled. Remaining penalty: ₦${newPenalty.toLocaleString()}.`
      ).catch(() => {});
      try { await sendTermiiSMS(userId, `Partial penalty of ₦${remaining.toLocaleString()} settled.`); } catch (e) {}
      remaining = 0;
    }
  }

  // Return any leftover amount to be credited after penalties are handled
  return Math.floor(remaining);
};


/**
 * Create a new PENDING transaction record.
 * Called at payment initialisation time — before the user visits Paystack.
 *
 * @param {string} userId
 * @param {string|null} planId      - savings_plans.id (null for plain wallet top-ups)
 * @param {string} type             - 'deposit' | 'withdrawal' | 'membership' | 'penalty'
 * @param {number} amount
 * @param {string} reference        - Unique gateway reference
 * @returns {Promise<object>}
 */
export const createTransaction = async (userId, planId, type, amount, reference, paymentProvider = null) => {
  const text = `
    INSERT INTO transactions (user_id, plan_id, type, amount, reference, payment_provider, status)
    VALUES ($1, $2, $3, $4, $5, $6, 'pending')
    ON CONFLICT (reference) DO NOTHING
    RETURNING *;
  `;
  const { rows } = await query(text, [userId, planId, type, amount, reference, paymentProvider]);

  // If a row already existed for this reference return the existing one
  if (!rows[0]) {
    const existing = await query(
      'SELECT * FROM transactions WHERE reference = $1',
      [reference]
    );
    return existing.rows[0];
  }
  return rows[0];
};

// ─────────────────────────────────────────────────────────────────────────────
// IDEMPOTENT PAYMENT PROCESSOR
// ─────────────────────────────────────────────────────────────────────────────

export const processCompletedPayment = async (
  reference,
  verifiedAmount = null,
  gatewayRef = null,
  provider = null
) => {

  const client = await getClient();
  let clearanceRestrictionContext = null;

  try {

    await client.query('BEGIN');

    console.log('====================================');
    console.log('[PAYMENT PROCESSING STARTED]');
    console.log('REFERENCE:', reference);
    console.log('AMOUNT:', verifiedAmount);
    console.log('====================================');

    // =====================================================
    // LOCK TRANSACTION ROW
    // =====================================================

    const { rows: lockRows } = await client.query(
      `
        SELECT *
        FROM transactions
        WHERE reference = $1
        FOR UPDATE
      `,
      [reference]
    );

    if (lockRows.length === 0) {

      await client.query('ROLLBACK');

      throw new Error(
        `REFERENCE_NOT_FOUND: ${reference}`
      );
    }

    const transaction = lockRows[0];

    console.log(
      '[TRANSACTION FOUND]',
      transaction.id
    );

    // =====================================================
    // IDEMPOTENCY CHECK
    // =====================================================

    if (transaction.status === 'completed') {

      await client.query('ROLLBACK');

      console.warn(
        '[DUPLICATE PAYMENT BLOCKED]',
        reference
      );

      return {
        isDuplicate: true,
        transaction
      };
    }

    // =====================================================
    // VERIFY AMOUNT
    // =====================================================

    if (verifiedAmount !== null) {

      const storedAmount = parseFloat(
        transaction.amount
      );

      const diff = Math.abs(
        storedAmount - verifiedAmount
      );

      if (diff > 0.01) {

        await client.query('ROLLBACK');

        throw new Error(
          `AMOUNT_MISMATCH: Expected ${storedAmount} but got ${verifiedAmount}`
        );
      }
    }

    // =====================================================
    // MARK TRANSACTION COMPLETED
    // =====================================================

    const { rows: updatedTxRows } = await client.query(
      `
        UPDATE transactions
        SET
          status = 'completed',
          provider_reference = COALESCE($1, provider_reference),
          gateway_reference = COALESCE($1, gateway_reference),
          payment_provider = COALESCE($2, payment_provider)
        WHERE reference = $3
        RETURNING *
      `,
      [gatewayRef, provider, reference]
    );

    const completedTx = updatedTxRows[0];

    if (
      completedTx.type === 'clearance' &&
      completedTx.plan_id
    ) {
      const restriction = await evaluateClearanceRestrictions(
        client,
        completedTx.user_id,
        completedTx.plan_id
      );
      if (!restriction.allowed) {
        clearanceRestrictionContext = {
          userId: completedTx.user_id,
          planId: completedTx.plan_id,
          reasons: restriction.reasons,
          details: restriction.details
        };
        throw createClearanceRestrictionError(
          restriction.reasons,
          restriction.details
        );
      }
    }

    // =====================================================
    // HANDLE TRANSACTION TYPES
    // =====================================================

    let creditAmount = Math.floor(parseFloat(completedTx.amount));

    if (
      completedTx.type === 'deposit' ||
      completedTx.type === 'wallet_topup' ||
      completedTx.type === 'contribution'
    ) {

      // =========================================
      // SAVINGS PLAN CONTRIBUTION
      // =========================================

      if (completedTx.plan_id) {

        if (creditAmount > 0) {

          // Cap plan credit at target_amount; route excess to wallet
          const { rows: capPlanRows } = await client.query(
            `
              SELECT current_amount, target_amount
              FROM savings_plans
              WHERE id = $1
              FOR UPDATE
            `,
            [completedTx.plan_id]
          );

          let toPlan = creditAmount;
          let toWallet = 0;

          if (capPlanRows.length > 0) {
            const tAmount = parseFloat(capPlanRows[0].target_amount || 0);
            const cAmount = parseFloat(capPlanRows[0].current_amount || 0);
            if (tAmount > 0) {
              const remaining = Math.floor(tAmount - cAmount);
              if (remaining <= 0) {
                toPlan = 0;
                toWallet = creditAmount;
              } else if (remaining < creditAmount) {
                toPlan = remaining;
                toWallet = creditAmount - remaining;
              }
            }
          }

          if (toPlan > 0) {
            await client.query(
              `
                UPDATE savings_plans
                SET
                  current_amount =
                    COALESCE(current_amount, 0) + $1,
                  updated_at = CURRENT_TIMESTAMP
                WHERE id = $2
              `,
              [
                toPlan,
                completedTx.plan_id
              ]
            );
          }

          if (toWallet > 0) {
            await client.query(
              `
                UPDATE users
                SET
                  available_balance =
                    COALESCE(available_balance, 0) + $1,
                  wallet_balance =
                    COALESCE(wallet_balance, 0) + $1
                WHERE id = $2
              `,
              [
                toWallet,
                completedTx.user_id
              ]
            );
            console.log(
              `[PLAN TARGET CAP] Plan ${completedTx.plan_id} at target — ₦${toWallet} routed to wallet`
            );
          }
        }

        console.log(
          '[PLAN UPDATED]',
          completedTx.plan_id
        );

      } else {

        // =========================================
        // WALLET FUNDING
        // =========================================

        if (creditAmount > 0) {
          await client.query(
            `
              UPDATE users
              SET
                available_balance =
                  COALESCE(available_balance, 0) + $1,

                wallet_balance =
                  COALESCE(wallet_balance, 0) + $1

              WHERE id = $2
            `,
            [
              creditAmount,
              completedTx.user_id
            ]
          );
        }

        console.log(
          `[WALLET CREDITED] USER ${completedTx.user_id} +₦${creditAmount}`
        );

        // =========================================
        // FETCH UPDATED BALANCE
        // =========================================

        const { rows: updatedUser } =
          await client.query(
            `
              SELECT
                wallet_balance,
                available_balance
              FROM users
              WHERE id = $1
            `,
            [completedTx.user_id]
          );

        console.log(
          '[UPDATED USER BALANCE]',
          updatedUser[0]
        );

        // =========================================
        // CREATE LEDGER ENTRY
        // =========================================

        if (creditAmount > 0) {
          await createWalletLedgerEntry(
            client,
            completedTx.user_id,
            'credit',
            creditAmount,
            reference,
            'Wallet Top-up'
          );
        }

      }
    } else if (
      completedTx.type === 'membership'
    ) {

      await client.query(
        `
          UPDATE users
          SET has_paid_membership = TRUE
          WHERE id = $1
        `,
        [completedTx.user_id]
      );

      const { rows: memberRows } = await client.query(
        `SELECT first_name, last_name FROM users WHERE id = $1`,
        [completedTx.user_id]
      );
      const memberName = memberRows[0]
        ? `${memberRows[0].first_name} ${memberRows[0].last_name}`
        : 'A user';

      await createNotification(
        completedTx.user_id,
        'PAYMENT',
        'Membership Activated',
        'Your membership has been activated successfully.'
      ).catch(() => {});

      const { rows: adminRows } = await client.query(
        `SELECT id FROM users WHERE role = 'admin'`
      );
      for (const admin of adminRows) {
        await createNotification(
          admin.id,
          'PAYMENT',
          'New Member',
          `${memberName} has activated their membership.`
        ).catch(() => {});
      }

      console.log(
        '[MEMBERSHIP ACTIVATED]'
      );

    } else if (
      completedTx.type === 'clearance'
    ) {

      const { rows: planRows } =
        await client.query(
          `
            SELECT *
            FROM savings_plans
            WHERE id = $1
            FOR UPDATE
          `,
          [completedTx.plan_id]
        );

      if (planRows.length > 0) {

        const plan = planRows[0];
        const accounts = plan.number_of_accounts || 1;
        const accountsCleared = parseInt(
          plan.accounts_cleared || 0, 10
        );

        let isBulk = true;
        let accountIndex = -1;
        if (completedTx.reference) {
          const parts =
            completedTx.reference.split('@@');
          if (
            parts[0] === 'PM-CLR' &&
            parts.length >= 3
          ) {
            if (parts[1] === 'ALL') {
              isBulk = true;
            } else {
              const parsed = parseInt(parts[1], 10);
              if (!isNaN(parsed)) {
                accountIndex = parsed;
                isBulk = false;
              }
            }
          }
        }

        const newCleared = isBulk
          ? accounts
          : Math.min(accountsCleared + 1, accounts);

        if (newCleared < accounts) {

          await client.query(
            `
              UPDATE savings_plans
              SET
                accounts_cleared = $1,
                updated_at = CURRENT_TIMESTAMP
              WHERE id = $2
            `,
            [newCleared, completedTx.plan_id]
          );

        } else {

          let payoutDate;
          const planStart = new Date(plan.start_date);
          switch (plan.plan_name) {
            case 'CREST':
              payoutDate = new Date(
                planStart.getTime() +
                  (98 * 24 * 60 * 60 * 1000)
              );
              break;
            case 'SILVER':
            case 'GOLDEN_BASKET':
              payoutDate = new Date(
                planStart.getTime() +
                  (364 * 24 * 60 * 60 * 1000)
              );
              break;
            default:
              payoutDate = new Date(
                Date.now() +
                  (14 * 24 * 60 * 60 * 1000)
              );
          }

          await client.query(
            `
              UPDATE savings_plans
              SET
                status = 'pending_settlement',
                clearance_paid = TRUE,
                clearance_date = CURRENT_TIMESTAMP,
                accounts_cleared = $1,
                payout_date = $2,
                updated_at = CURRENT_TIMESTAMP
              WHERE id = $3
            `,
            [
              newCleared,
              payoutDate,
              completedTx.plan_id
            ]
          );

          const expectedAmount =
            plan.plan_name === 'CREST'
              ? 96000
              : plan.plan_name === 'SILVER'
              ? 150000
              : plan.target_amount;

          const { rows: payoutRows } =
            await client.query(
              `
                SELECT *
                FROM payouts
                WHERE plan_id = $1
              `,
              [completedTx.plan_id]
            );

          if (payoutRows.length === 0) {

            await client.query(
              `
                INSERT INTO payouts
                (
                  user_id,
                  plan_id,
                  amount,
                  payout_type,
                  status
                )
                VALUES
                (
                  $1,
                  $2,
                  $3,
                  'cash',
                  'pending'
                )
              `,
              [
                completedTx.user_id,
                completedTx.plan_id,
                expectedAmount
              ]
            );
          }
        }

        console.log(
          '[CLEARANCE PAYMENT PROCESSED]',
          completedTx.plan_id
        );
      }
    }

    // =====================================================
    // COMMIT
    // =====================================================

    await client.query('COMMIT');


    console.log(
      '[PAYMENT PROCESS COMPLETED SUCCESSFULLY]'
    );

    return {
      isDuplicate: false,
      transaction: completedTx
    };

  } catch (error) {

    await client.query('ROLLBACK');

    if (
      error.code === 'CLEARANCE_RESTRICTED' &&
      clearanceRestrictionContext
    ) {
      await notifyClearanceRestriction(
        clearanceRestrictionContext.userId,
        clearanceRestrictionContext.planId,
        clearanceRestrictionContext.reasons,
        clearanceRestrictionContext.details
      );
    }

    console.error(
      '[processCompletedPayment ERROR]',
      error
    );

    throw error;

  } finally {

    client.release();
  }
};

/**
 * Create a ledger entry in wallet_transactions
 */
export const createWalletLedgerEntry = async (client, userId, type, amount, reference, description) => {
  const sql = `
    INSERT INTO wallet_transactions (user_id, type, amount, reference, description)
    VALUES ($1, $2, $3, $4, $5)
    RETURNING *;
  `;
  const { rows } = await client.query(sql, [userId, type, amount, reference, description]);
  return rows[0];
};

// ─────────────────────────────────────────────────────────────────────────────
// LEGACY HELPER (kept for non-payment status updates, e.g. setting 'failed')
// DO NOT use this to mark transactions 'completed' — use processCompletedPayment.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Update a transaction's status (for non-payment flows, e.g. marking failed).
 * Does NOT trigger any wallet side-effects.
 *
 * @param {string} reference
 * @param {'failed'|'pending'} status
 * @returns {Promise<object|null>}
 */
export const updateTransactionStatus = async (reference, status) => {
  if (status === 'completed') {
    throw new Error(
      'updateTransactionStatus must not be used to mark transactions completed. ' +
      'Use processCompletedPayment() instead.'
    );
  }
  const { rows } = await query(
    `UPDATE transactions SET status = $1 WHERE reference = $2 RETURNING *`,
    [status, reference]
  );
  return rows[0] || null;
};

/**
 * Get all transactions for a user, newest first.
 *
 * @param {string} userId
 * @returns {Promise<object[]>}
 */
export const getUserTransactions = async (userId) => {
  const sql = `
    SELECT t.*, COALESCE(p.plan_name, t.type) AS plan_name
    FROM transactions t
    LEFT JOIN savings_plans p ON t.plan_id = p.id
    WHERE t.user_id = $1
    ORDER BY t.created_at DESC;
  `;
  const { rows } = await query(sql, [userId]);
  return rows;
};

/**
 * Look up a single transaction by reference.
 *
 * @param {string} reference
 * @returns {Promise<object|null>}
 */
export const getTransactionByReference = async (reference) => {
  const { rows } = await query(
    'SELECT * FROM transactions WHERE reference = $1',
    [reference]
  );
  return rows[0] || null;
};
