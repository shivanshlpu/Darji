import mongoose from 'mongoose';
import Order from '../models/Order.js';
import Expense from '../models/Expense.js';

export const getDashboardSummary = async (req, res) => {
  try {
    const todayStr = new Date().toISOString().slice(0, 10);
    const shopMatch = req.shopId && mongoose.Types.ObjectId.isValid(req.shopId)
      ? { shopId: new mongoose.Types.ObjectId(req.shopId), isDeleted: false }
      : { isDeleted: false };

    const weekDates = [];
    for (let i = 6; i >= 0; i--) {
      const d = new Date();
      d.setDate(d.getDate() - i);
      weekDates.push({
        date: d.toISOString().slice(0, 10),
        day: d.toLocaleDateString('en-IN', { weekday: 'short' }),
      });
    }
    const startDateStr = weekDates[0].date;

    const [orderAggResult, expenseAggResult, recentOrders] = await Promise.all([
      Order.aggregate([
        { $match: shopMatch },
        {
          $facet: {
            totals: [
              {
                $group: {
                  _id: null,
                  totalOrders: { $sum: 1 },
                  totalPending: {
                    $sum: {
                      $cond: [
                        { $ne: ['$status', 'cancelled'] },
                        { $ifNull: ['$pendingAmount', { $ifNull: ['$balanceDue', 0] }] },
                        0,
                      ],
                    },
                  },
                  ordersDueToday: {
                    $sum: {
                      $cond: [
                        {
                          $and: [
                            { $not: { $in: ['$status', ['delivered', 'completed', 'cancelled']] } },
                            { $ne: ['$deliveryDate', null] },
                            {
                              $eq: [
                                { $dateToString: { format: '%Y-%m-%d', date: '$deliveryDate' } },
                                todayStr,
                              ],
                            },
                          ],
                        },
                        1,
                        0,
                      ],
                    },
                  },
                },
              },
            ],
            statusCounts: [
              { $group: { _id: '$status', value: { $sum: 1 } } },
            ],
            salesByDayFromPayments: [
              { $match: { 'payments.0': { $exists: true } } },
              { $unwind: '$payments' },
              {
                $project: {
                  amount: { $ifNull: ['$payments.amount', 0] },
                  dateStr: {
                    $cond: [
                      { $ifNull: ['$payments.date', false] },
                      { $dateToString: { format: '%Y-%m-%d', date: '$payments.date' } },
                      '',
                    ],
                  },
                },
              },
              { $match: { dateStr: { $gte: startDateStr, $lte: todayStr } } },
              { $group: { _id: '$dateStr', sales: { $sum: '$amount' } } },
            ],
            salesByDayLegacy: [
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
              { $match: { dateStr: { $gte: startDateStr, $lte: todayStr } } },
              { $group: { _id: '$dateStr', sales: { $sum: '$amount' } } },
            ],
          },
        },
      ]),
      Expense.aggregate([
        { $match: { ...shopMatch, date: { $gte: startDateStr, $lte: todayStr } } },
        { $group: { _id: '$date', expenses: { $sum: { $ifNull: ['$amount', 0] } } } },
      ]),
      Order.find(shopMatch)
        .select('orderNumber tokenNumber customerName status deliveryDate grandTotal paidAmount pendingAmount balanceDue paymentStatus createdAt')
        .sort({ createdAt: -1 })
        .limit(8)
        .lean(),
    ]);

    const facets = orderAggResult[0] || {};
    const totals = facets.totals?.[0] || { totalOrders: 0, totalPending: 0, ordersDueToday: 0 };

    const salesMap = new Map();
    for (const row of [...(facets.salesByDayFromPayments || []), ...(facets.salesByDayLegacy || [])]) {
      salesMap.set(row._id, (salesMap.get(row._id) || 0) + (row.sales || 0));
    }

    const expMap = new Map();
    for (const row of expenseAggResult || []) {
      expMap.set(row._id, row.expenses || 0);
    }

    const weeklyData = weekDates.map(({ day, date }) => ({
      day,
      date,
      sales: salesMap.get(date) || 0,
      expenses: expMap.get(date) || 0,
    }));

    const statusDistribution = (facets.statusCounts || []).map((row) => ({
      name: row._id,
      value: row.value,
    }));

    res.json({
      success: true,
      data: {
        todaySales: salesMap.get(todayStr) || 0,
        totalPending: totals.totalPending || 0,
        ordersDueToday: totals.ordersDueToday || 0,
        todayExpenses: expMap.get(todayStr) || 0,
        totalOrders: totals.totalOrders || 0,
        weeklyData,
        statusDistribution,
        recentOrders,
      },
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};
