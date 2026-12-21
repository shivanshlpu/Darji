import mongoose from 'mongoose';
import Cashbook from '../models/Cashbook.js';
import Order from '../models/Order.js';
import Expense from '../models/Expense.js';

async function aggregateSalesForDate(shopId, dateStr) {
  const shopMatch = shopId && mongoose.Types.ObjectId.isValid(shopId)
    ? { shopId: new mongoose.Types.ObjectId(shopId), isDeleted: false }
    : { isDeleted: false };

  const [res] = await Order.aggregate([
    { $match: shopMatch },
    {
      $facet: {
        fromPayments: [
          { $match: { 'payments.0': { $exists: true } } },
          { $unwind: '$payments' },
          {
            $project: {
              amount: { $ifNull: ['$payments.amount', 0] },
              mode: { $ifNull: ['$payments.mode', 'cash'] },
              dateStr: {
                $cond: [
                  { $ifNull: ['$payments.date', false] },
                  { $dateToString: { format: '%Y-%m-%d', date: '$payments.date' } },
                  '',
                ],
              },
            },
          },
          { $match: { dateStr } },
          {
            $group: {
              _id: null,
              cash: { $sum: { $cond: [{ $eq: ['$mode', 'cash'] }, '$amount', 0] } },
              online: { $sum: { $cond: [{ $ne: ['$mode', 'cash'] }, '$amount', 0] } },
            },
          },
        ],
        fromLegacy: [
          { $match: { 'payments.0': { $exists: false } } },
          {
            $project: {
              amount: { $ifNull: ['$paidAmount', { $ifNull: ['$advancePaid', 0] }] },
              dateObj: { $ifNull: ['$orderDate', '$createdAt'] },
            },
          },
          {
            $project: {
              amount: 1,
              dateStr: {
                $cond: [
                  { $ifNull: ['$dateObj', false] },
                  { $dateToString: { format: '%Y-%m-%d', date: '$dateObj' } },
                  '',
                ],
              },
            },
          },
          { $match: { dateStr } },
          { $group: { _id: null, cash: { $sum: '$amount' } } },
        ],
      },
    },
  ]);

  const payRow = res?.fromPayments?.[0] || { cash: 0, online: 0 };
  const legacyRow = res?.fromLegacy?.[0] || { cash: 0 };
  return {
    cashSales: (payRow.cash || 0) + (legacyRow.cash || 0),
    onlineSales: payRow.online || 0,
  };
}

export const getCashbookByDate = async (req, res) => {
  try {
    const date = req.params.date || new Date().toISOString().slice(0, 10);

    const [existing, sales, todayExpenses] = await Promise.all([
      Cashbook.findOne({ shopId: req.shopId, date, isDeleted: false }).lean(),
      aggregateSalesForDate(req.shopId, date),
      Expense.find({ shopId: req.shopId, date, paymentMode: 'cash', isDeleted: false })
        .select('type amount')
        .lean(),
    ]);

    const { cashSales, onlineSales } = sales;
    const totalExpenses = todayExpenses.filter(e => e.type !== 'income').reduce((s, e) => s + e.amount, 0);
    const totalExtraCashIncome = todayExpenses.filter(e => e.type === 'income').reduce((s, e) => s + e.amount, 0);

    const openingCash = existing ? existing.openingCash : 12500;
    const closingCashExpected = openingCash + cashSales + totalExtraCashIncome - totalExpenses;

    res.json({
      success: true,
      data: {
        date,
        openingCash,
        cashSales,
        onlineSales,
        totalExtraCashIncome,
        totalExpenses,
        closingCashExpected,
        closingCashActual: existing ? existing.closingCashActual : closingCashExpected,
        mismatch: existing ? existing.mismatch : 0,
        mismatchReason: existing ? existing.mismatchReason : '',
      },
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

export const closeCashbook = async (req, res) => {
  try {
    const { date, openingCash, closingCashActual, mismatchReason } = req.body;

    const [{ cashSales }, todayExpenses] = await Promise.all([
      aggregateSalesForDate(req.shopId, date),
      Expense.find({ shopId: req.shopId, date, paymentMode: 'cash', isDeleted: false })
        .select('type amount')
        .lean(),
    ]);

    const totalExpenses = todayExpenses.filter(e => e.type !== 'income').reduce((s, e) => s + e.amount, 0);
    const totalExtraCashIncome = todayExpenses.filter(e => e.type === 'income').reduce((s, e) => s + e.amount, 0);

    const closingCashExpected = openingCash + cashSales + totalExtraCashIncome - totalExpenses;
    const mismatch = closingCashActual - closingCashExpected;

    if (mismatch !== 0 && !mismatchReason?.trim()) {
      return res.status(400).json({
        success: false,
        message: 'Section 7.5 Rule: Cash mismatch reason is mandatory when mismatch != 0.',
      });
    }

    const cashbook = await Cashbook.findOneAndUpdate(
      { shopId: req.shopId, date, isDeleted: false },
      {
        shopId: req.shopId,
        date,
        isDeleted: false,
        openingCash,
        cashSales,
        totalExpenses,
        closingCashExpected,
        closingCashActual,
        mismatch,
        mismatchReason: mismatchReason || '',
      },
      { new: true, upsert: true }
    );

    res.json({ success: true, data: cashbook });
  } catch (err) {
    res.status(400).json({ success: false, message: err.message });
  }
};
