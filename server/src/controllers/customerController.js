import mongoose from 'mongoose';
import Customer from '../models/Customer.js';
import Order from '../models/Order.js';
import Measurement from '../models/Measurement.js';

// Explicit allow-list to block mass-assignment (shopId, isDeleted, _id, syncVersion, etc.)
const CUSTOMER_ALLOWED_FIELDS = ['name', 'mobile', 'whatsapp', 'address', 'gender', 'photoUrl', 'dob', 'anniversary', 'notes', 'tags'];
function pickCustomerFields(body = {}) {
  const clean = {};
  for (const field of CUSTOMER_ALLOWED_FIELDS) {
    if (body[field] !== undefined) clean[field] = body[field];
  }
  return clean;
}

export const getCustomers = async (req, res) => {
  try {
    const { search, tag, pendingOnly, fields, page, limit } = req.query;
    const query = { isDeleted: false };
    if (req.shopId) query.shopId = req.shopId;

    if (search) {
      query.$or = [
        { name: { $regex: search, $options: 'i' } },
        { mobile: { $regex: search, $options: 'i' } },
        { address: { $regex: search, $options: 'i' } },
      ];
    }

    if (tag) query.tags = tag;

    const pageNum = parseInt(page, 10);
    const limitNum = parseInt(limit, 10);
    const isPaginated = Number.isFinite(pageNum) && pageNum > 0 && Number.isFinite(limitNum) && limitNum > 0;
    const safeLimit = isPaginated ? Math.min(limitNum, 200) : 0;

    let customerQuery = Customer.find(query).sort({ updatedAt: -1 });
    if (fields === 'lite') {
      customerQuery = customerQuery.select('-photoUrl');
    }

    // Apply skip/limit in DB only when pendingOnly isn't filtering dynamically computed balances
    if (isPaginated && pendingOnly !== 'true') {
      customerQuery = customerQuery.skip((pageNum - 1) * safeLimit).limit(safeLimit);
    }

    let customers = await customerQuery.lean();

    // Compute live spending/pending via MongoDB aggregation pipeline (never loads full Order docs into RAM)
    const custIds = customers.map(c => c._id);
    const custNames = customers.map(c => c.name).filter(Boolean);

    const orderMatch = {
      isDeleted: false,
      status: { $ne: 'cancelled' },
      $or: [
        { customerId: { $in: custIds } },
        { customerName: { $in: custNames } },
      ],
    };
    if (req.shopId && mongoose.Types.ObjectId.isValid(req.shopId)) {
      orderMatch.shopId = new mongoose.Types.ObjectId(req.shopId);
    }

    const effectiveGrandTotalExpr = {
      $cond: [
        { $gt: [{ $ifNull: ['$grandTotal', 0] }, 0] },
        '$grandTotal',
        {
          $cond: [
            { $gt: [{ $ifNull: ['$totalAmount', 0] }, 0] },
            '$totalAmount',
            { $ifNull: ['$subtotal', 0] },
          ],
        },
      ],
    };

    const orderStats = customers.length > 0
      ? await Order.aggregate([
          { $match: orderMatch },
          {
            $project: {
              customerId: 1,
              customerNameLower: { $toLower: { $trim: { input: { $ifNull: ['$customerName', ''] } } } },
              grandTotal: effectiveGrandTotalExpr,
              pending: {
                $ifNull: [
                  '$pendingAmount',
                  {
                    $ifNull: [
                      '$balanceDue',
                      {
                        $max: [
                          0,
                          { $subtract: [effectiveGrandTotalExpr, { $ifNull: ['$paidAmount', 0] }] },
                        ],
                      },
                    ],
                  },
                ],
              },
              lastDate: { $ifNull: ['$orderDate', '$createdAt'] },
            },
          },
          {
            $group: {
              _id: { customerId: '$customerId', customerNameLower: '$customerNameLower' },
              totalSpending: { $sum: '$grandTotal' },
              pendingAmount: { $sum: '$pending' },
              lastVisit: { $max: '$lastDate' },
            },
          },
        ])
      : [];

    const idToCust = new Map();
    const nameToCust = new Map();
    for (const c of customers) {
      idToCust.set(c._id.toString(), c);
      if (c.name) nameToCust.set(c.name.trim().toLowerCase(), c);
    }

    const customerOrderMap = new Map();
    for (const row of orderStats) {
      const cIdStr = row._id?.customerId ? row._id.customerId.toString() : '';
      const cName = row._id?.customerNameLower || '';
      const matchedCust = (cIdStr ? idToCust.get(cIdStr) : null) || (cName ? nameToCust.get(cName) : null);
      if (!matchedCust) continue;

      const key = matchedCust._id.toString();
      if (!customerOrderMap.has(key)) {
        customerOrderMap.set(key, { totalSpending: 0, pendingAmount: 0, lastVisit: null });
      }
      const data = customerOrderMap.get(key);
      data.totalSpending += Number(row.totalSpending) || 0;
      data.pendingAmount += Number(row.pendingAmount) || 0;
      if (row.lastVisit && (!data.lastVisit || new Date(row.lastVisit) > new Date(data.lastVisit))) {
        data.lastVisit = row.lastVisit;
      }
    }

    customers = customers.map(c => {
      const stats = customerOrderMap.get(c._id.toString());
      return {
        ...c,
        totalSpending: stats ? stats.totalSpending : 0,
        pendingAmount: stats ? stats.pendingAmount : 0,
        lastVisit: stats?.lastVisit || c.lastVisit,
      };
    });

    if (pendingOnly === 'true') {
      customers = customers.filter(c => (c.pendingAmount || 0) > 0);
      if (isPaginated) {
        const start = (pageNum - 1) * safeLimit;
        customers = customers.slice(start, start + safeLimit);
      }
    }

    res.json({
      success: true,
      count: customers.length,
      ...(isPaginated ? { page: pageNum, limit: safeLimit } : {}),
      data: customers,
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

export const getCustomerById = async (req, res) => {
  try {
    const query = { _id: req.params.id, isDeleted: false };
    if (req.shopId) query.shopId = req.shopId;
    const customer = await Customer.findOne(query).lean();
    if (!customer) return res.status(404).json({ success: false, message: 'Customer not found' });

    const orderQuery = {
      isDeleted: false,
      status: { $ne: 'cancelled' },
      $or: [
        { customerId: customer._id },
        ...(customer.name ? [{ customerName: customer.name }] : [])
      ]
    };
    if (req.shopId) orderQuery.shopId = req.shopId;

    const orders = await Order.find(orderQuery)
      .select('subtotal grandTotal totalAmount paidAmount advancePaid pendingAmount balanceDue createdAt orderDate')
      .lean();

    let liveSpending = 0;
    let livePending = 0;
    let lastVisit = customer.lastVisit;

    for (const o of orders) {
      const grandTotal = Number(o.grandTotal || o.totalAmount || o.subtotal || 0);
      const pending = Number(o.pendingAmount !== undefined ? o.pendingAmount : (o.balanceDue !== undefined ? o.balanceDue : Math.max(0, grandTotal - (o.paidAmount || 0))));
      liveSpending += grandTotal;
      livePending += pending;
      const oDate = o.orderDate || o.createdAt;
      if (oDate && (!lastVisit || new Date(oDate) > new Date(lastVisit))) {
        lastVisit = oDate;
      }
    }

    customer.totalSpending = liveSpending > 0 ? liveSpending : (customer.totalSpending || 0);
    customer.pendingAmount = livePending;
    customer.lastVisit = lastVisit;

    res.json({ success: true, data: customer });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

export const createCustomer = async (req, res) => {
  try {
    const safeData = pickCustomerFields(req.body);
    const customer = await Customer.create({
      ...safeData,
      shopId: req.shopId,
    });
    res.status(201).json({ success: true, data: customer });
  } catch (err) {
    res.status(400).json({ success: false, message: err.message });
  }
};

export const updateCustomer = async (req, res) => {
  try {
    const safeData = pickCustomerFields(req.body);
    const customer = await Customer.findOneAndUpdate(
      { _id: req.params.id, shopId: req.shopId, isDeleted: false },
      { ...safeData, $inc: { syncVersion: 1 } },
      { new: true }
    );
    if (!customer) return res.status(404).json({ success: false, message: 'Customer not found' });
    res.json({ success: true, data: customer });
  } catch (err) {
    res.status(400).json({ success: false, message: err.message });
  }
};

export const deleteCustomer = async (req, res) => {
  try {
    const id = req.params.id;
    if (mongoose.Types.ObjectId.isValid(id)) {
      let customer = await Customer.findById(id);
      if (!customer && req.shopId) {
        customer = await Customer.findOne({ _id: id, shopId: req.shopId });
      }
      if (customer) {
        customer.isDeleted = true;
        customer.syncVersion = (customer.syncVersion || 1) + 1;
        await customer.save();
      } else {
        await Customer.updateOne({ _id: id }, { $set: { isDeleted: true }, $inc: { syncVersion: 1 } });
      }

      await Measurement.updateMany({ customerId: id }, { $set: { isDeleted: true } });
    }

    res.json({ success: true, message: 'Customer deleted successfully' });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

export const bulkDeleteCustomers = async (req, res) => {
  try {
    const { ids } = req.body;
    if (!Array.isArray(ids) || ids.length === 0) {
      return res.status(400).json({ success: false, message: 'No customer IDs provided' });
    }

    const validObjectIds = ids.filter(id => mongoose.Types.ObjectId.isValid(id));
    if (validObjectIds.length > 0) {
      await Customer.updateMany(
        { _id: { $in: validObjectIds } },
        { $set: { isDeleted: true }, $inc: { syncVersion: 1 } }
      );

      await Measurement.updateMany(
        { customerId: { $in: validObjectIds } },
        { $set: { isDeleted: true } }
      );
    }

    res.json({ success: true, message: `${ids.length} customers deleted successfully` });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

