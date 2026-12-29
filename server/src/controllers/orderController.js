import mongoose from 'mongoose';
import Order from '../models/Order.js';
import Customer from '../models/Customer.js';
import Measurement from '../models/Measurement.js';
import Shop from '../models/Shop.js';
import Counter from '../models/Counter.js';
import { sendWhatsappMessage } from '../services/whatsapp.service.js';

async function getMaxExistingNumericSuffix(query, field, pattern) {
  const docs = await Order.find(query).select(field).lean();
  let maxNum = 0;
  for (const doc of docs) {
    const raw = doc[field];
    if (typeof raw !== 'string') continue;
    const match = raw.match(pattern);
    if (match) {
      const n = parseInt(match[1], 10);
      if (Number.isFinite(n) && n > maxNum) maxNum = n;
    }
  }
  return maxNum;
}

    // Atomic per-shop counter seeded from max existing sequence (safe after hard deletes)
async function getNextAtomicSequence(shopId, periodKey, maxSeqFn) {
  let counter = await Counter.findOneAndUpdate(
    { shopId, periodKey },
    { $inc: { seq: 1 } },
    { new: true, upsert: true }
  );

  // If counter was just created on a shop with existing orders, jump past max existing sequence once
  if (counter.seq === 1 && typeof maxSeqFn === 'function') {
    const existingMax = await maxSeqFn();
    if (existingMax >= 1) {
      counter = await Counter.findOneAndUpdate(
        { shopId, periodKey, seq: { $lt: existingMax + 1 } },
        { $set: { seq: existingMax + 1 } },
        { new: true }
      ) || await Counter.findOneAndUpdate(
        { shopId, periodKey },
        { $inc: { seq: 1 } },
        { new: true }
      );
    }
  }

  return counter.seq;
}

const ORDER_BLOCKED_FIELDS = new Set(['_id', 'shopId', 'isDeleted', 'syncVersion', 'createdAt', 'updatedAt', '__v']);
function stripBlockedOrderFields(body = {}) {
  const clean = {};
  for (const [k, v] of Object.entries(body)) {
    if (!ORDER_BLOCKED_FIELDS.has(k)) clean[k] = v;
  }
  return clean;
}

const ALLOWED_TRANSITIONS = {
  pending: ['preparing', 'cutting', 'stitching', 'trial', 'ready', 'completed', 'delivered', 'cancelled'],
  preparing: ['ready', 'completed', 'delivered', 'cancelled'],
  cutting: ['stitching', 'preparing', 'ready', 'completed', 'delivered', 'cancelled'],
  stitching: ['trial', 'preparing', 'ready', 'completed', 'delivered', 'cancelled'],
  trial: ['ready', 'completed', 'delivered', 'cancelled'],
  ready: ['completed', 'delivered', 'cancelled'],
  completed: [],
  delivered: [],
  cancelled: [],
};

async function findOrderByIdOrNumber(idParam) {
  if (!idParam) return null;
  const isObjectId = mongoose.Types.ObjectId.isValid(idParam);
  let order = null;
  if (isObjectId) {
    order = await Order.findOne({ _id: idParam, isDeleted: false });
  }
  if (!order) {
    order = await Order.findOne({ orderNumber: idParam, isDeleted: false });
  }
  if (!order) {
    order = await Order.findOne({ tokenNumber: idParam, isDeleted: false });
  }
  return order;
}

/**
 * Dispatches a short, professional "Thank You" WhatsApp notification from "DARJI"
 * thanking the customer for choosing DARJI and inviting them to visit again (pure English, no amounts).
 */
export async function sendThankYouWhatsAppNotification(order) {
  try {
    let rawMobile = order?.customerMobile || order?.customerPhone || '';
    if (!rawMobile && order?.customerId) {
      const cust = await Customer.findById(order.customerId).select('mobile whatsapp').lean();
      rawMobile = cust?.whatsapp || cust?.mobile || '';
    }
    if (!rawMobile) {
      console.warn(`⚠️ [WhatsApp Thank You Skipped] No phone number for order ${order?.orderNumber || order?._id}`);
      return { sent: false, reason: 'Customer phone number is missing' };
    }
    const custName = order.customerName || 'Valued Customer';
    const refStr = order.tokenNumber || order.orderNumber || '';

    const thankYouText = `Dear ${custName},\n\nThank you for choosing DARJI!${refStr ? ` Your payment for order *${refStr}* has been received.` : ''} We truly appreciate your visit and trust in our service. We look forward to welcoming you again.\n\nWarm regards,\nDARJI`;

    const result = await sendWhatsappMessage(rawMobile, thankYouText);
    console.log(`✅ [WhatsApp Thank You] Delivered to ${rawMobile} for ${custName}`);
    return { sent: true, messageId: result?.messageId || null };
  } catch (err) {
    console.warn(`⚠️ [WhatsApp Thank You Warning] Could not deliver to ${order?.customerMobile || order?.customerPhone}:`, err.message);
    return { sent: false, reason: err.message };
  }
}

export const getOrders = async (req, res) => {
  try {
    const { status, paymentStatus, customerId, page, limit } = req.query;
    const query = { isDeleted: false };
    if (req.shopId) query.shopId = req.shopId;

    if (status && status !== 'all') {
      if (status === 'completed') {
        query.status = { $in: ['completed', 'delivered'] };
      } else if (status === 'preparing') {
        query.status = { $in: ['preparing', 'cutting', 'stitching', 'trial'] };
      } else {
        query.status = status;
      }
    }
    if (paymentStatus && paymentStatus !== 'all') query.paymentStatus = paymentStatus;
    if (customerId) query.customerId = customerId;

    let orderQuery = Order.find(query)
      .populate('customerId', 'name mobile phone address')
      .sort({ createdAt: -1 });

    // Optional backward-compatible pagination (?page=1&limit=50)
    const pageNum = parseInt(page, 10);
    const limitNum = parseInt(limit, 10);
    const isPaginated = Number.isFinite(pageNum) && pageNum > 0 && Number.isFinite(limitNum) && limitNum > 0;
    let total = null;

    if (isPaginated) {
      const safeLimit = Math.min(limitNum, 200);
      total = await Order.countDocuments(query);
      orderQuery = orderQuery.skip((pageNum - 1) * safeLimit).limit(safeLimit);
    }

    const orders = await orderQuery.lean();
    res.json({
      success: true,
      count: orders.length,
      ...(isPaginated ? { page: pageNum, limit: Math.min(limitNum, 200), total } : {}),
      data: orders,
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

export const createOrder = async (req, res) => {
  try {
    const body = { ...req.body };
    delete body._id;

    // 1. Resolve Shop ID
    let shopId = req.shopId;
    if (!shopId || !mongoose.Types.ObjectId.isValid(shopId)) {
      const activeShop = await Shop.findOne({});
      if (activeShop) {
        shopId = activeShop._id;
      } else {
        const newShop = await Shop.create({
          name: 'Darji Premium Tailors',
          phone: '+91 99999 99999',
          email: 'admin@darjitailors.com',
          address: 'Surat, Gujarat',
        });
        shopId = newShop._id;
      }
    }

    // 2. Resolve Customer ID and save Address
    let customerId = body.customerId;
    let cust = null;
    if (customerId && mongoose.Types.ObjectId.isValid(customerId)) {
      cust = await Customer.findById(customerId);
      if (cust && body.customerAddress && (!cust.address || cust.address !== body.customerAddress)) {
        cust.address = body.customerAddress.trim();
        await cust.save();
      }
    } else {
      const rawMobile = String(body.customerMobile || body.customerPhone || '').trim();
      if (rawMobile) {
        cust = await Customer.findOne({
          $or: [
            { mobile: rawMobile },
            { whatsapp: rawMobile },
            { mobile: { $regex: rawMobile.replace(/\D/g, '').slice(-10) || '___NONE___' } }
          ],
          isDeleted: false,
        });
      }
      if (cust) {
        customerId = cust._id;
        if (body.customerAddress && (!cust.address || cust.address !== body.customerAddress)) {
          cust.address = body.customerAddress.trim();
          await cust.save();
        }
      } else {
        cust = await Customer.create({
          shopId,
          name: body.customerName || 'Customer',
          mobile: rawMobile || '+91 9000000000',
          address: body.customerAddress ? body.customerAddress.trim() : '',
        });
        customerId = cust._id;
      }
    }

    // 3. Resolve Unique Order Number & Token Number via Atomic Counter (race-condition safe)
    const currentYear = new Date().getFullYear();
    let orderNumber = body.orderNumber;
    if (orderNumber) {
      const existing = await Order.findOne({ orderNumber, isDeleted: false }).select('_id').lean();
      if (existing) orderNumber = null;
    }

    if (!orderNumber) {
      const yearPrefix = new RegExp(`^ORD-${currentYear}-(\\d+)$`);
      let seq = await getNextAtomicSequence(
        shopId,
        `order-${currentYear}`,
        () => getMaxExistingNumericSuffix({ orderNumber: yearPrefix }, 'orderNumber', yearPrefix)
      );
      orderNumber = `ORD-${currentYear}-${String(seq).padStart(6, '0')}`;
      // Guard in case a legacy manual orderNumber collides
      let exists = await Order.findOne({ orderNumber }).select('_id').lean();
      while (exists) {
        seq = await getNextAtomicSequence(shopId, `order-${currentYear}`);
        orderNumber = `ORD-${currentYear}-${String(seq).padStart(6, '0')}`;
        exists = await Order.findOne({ orderNumber }).select('_id').lean();
      }
    }

    let tokenNumber = body.tokenNumber;
    if (!tokenNumber) {
      const tokenPattern = /^T-(\d+)$/;
      let tokenSeq = await getNextAtomicSequence(
        shopId,
        'token-main',
        async () => {
          const maxNum = await getMaxExistingNumericSuffix({ shopId }, 'tokenNumber', tokenPattern);
          return maxNum >= 100 ? maxNum - 100 : 0;
        }
      );
      tokenNumber = `T-${100 + tokenSeq}`;
      let tokenExists = await Order.findOne({ shopId, tokenNumber }).select('_id').lean();
      while (tokenExists) {
        tokenSeq = await getNextAtomicSequence(shopId, 'token-main');
        tokenNumber = `T-${100 + tokenSeq}`;
        tokenExists = await Order.findOne({ shopId, tokenNumber }).select('_id').lean();
      }
    }

    // 4. Sanitize Items Payload
    const items = Array.isArray(body.items) && body.items.length > 0
      ? body.items.map(it => ({
          name: it.name || 'Custom Garment',
          category: it.category || 'topWear',
          qty: Number(it.qty) || 1,
          price: Number(it.price) || 0,
          notes: it.notes || '',
          measurements: typeof it.measurements === 'object' && it.measurements ? it.measurements : {},
        }))
      : [{ name: 'Custom Suit', category: 'topWear', qty: 1, price: 1200, notes: '', measurements: {} }];

    const subtotal = Math.round(Number(body.subtotal) || items.reduce((sum, item) => sum + (item.qty * item.price), 0));
    const discountType = body.discountType || 'amount';
    const discountValue = Number(body.discountValue !== undefined ? body.discountValue : (body.discount || 0));
    let discount = 0;
    if (discountType === 'percent') {
      discount = Math.round((subtotal * discountValue) / 100);
    } else {
      discount = Math.round(discountValue);
    }
    const extraCharges = Math.round(Number(body.extraCharges) || 0);
    const grandTotal = Math.max(0, Math.round(subtotal - discount + extraCharges));
    const paidAmount = Math.round(Number(body.paidAmount !== undefined ? body.paidAmount : (body.advancePaid !== undefined ? body.advancePaid : 0)));
    const pendingAmount = Math.max(0, grandTotal - paidAmount);
    const paymentStatus = pendingAmount <= 0 ? 'paid' : paidAmount > 0 ? 'partial' : 'unpaid';
    const delDate = body.deliveryDate ? new Date(body.deliveryDate) : new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);

    const resolvedAddress = body.customerAddress ? body.customerAddress.trim() : (cust?.address || '');
    const resolvedMobile = body.customerMobile ? body.customerMobile.trim() : (body.customerPhone ? body.customerPhone.trim() : (cust?.mobile || ''));

    const initialPayments = [];
    const initialPaymentDate = body.orderDate ? new Date(body.orderDate) : new Date();
    if (paidAmount > 0) {
      initialPayments.push({
        amount: paidAmount,
        mode: body.paymentMode || 'cash',
        type: pendingAmount <= 0 ? 'final' : 'advance',
        date: initialPaymentDate,
        notes: body.paymentNotes || (pendingAmount <= 0 ? 'Full payment on order creation' : 'Advance payment on order creation'),
        receivedBy: req.user?.name || 'Owner',
      });
    }

    const order = await Order.create({
      shopId,
      orderNumber,
      tokenNumber,
      customerId,
      customerName: body.customerName || cust?.name || 'Customer',
      customerMobile: resolvedMobile,
      customerPhone: resolvedMobile,
      customerAddress: resolvedAddress,
      deliveryDate: delDate,
      priority: body.priority || 'normal',
      status: body.status || 'pending',
      items,
      notes: body.notes || '',
      subtotal,
      discount,
      discountType,
      discountValue,
      extraCharges,
      grandTotal,
      totalAmount: grandTotal,
      paidAmount,
      advancePaid: paidAmount,
      pendingAmount,
      balanceDue: pendingAmount,
      paymentStatus,
      payments: initialPayments,
      lastPaymentDate: paidAmount > 0 ? initialPaymentDate : null,
      timeline: [{ status: body.status || 'pending', timestamp: new Date(), updatedBy: 'Owner' }],
    });

    let whatsapp = null;
    if (paymentStatus === 'paid' && !body.skipThankYouWhatsapp) {
      whatsapp = await sendThankYouWhatsAppNotification(order);
    }

    res.status(201).json({ success: true, data: order, ...(whatsapp ? { whatsapp } : {}) });
  } catch (err) {
    console.error('[Order Create Error]:', err);
    res.status(400).json({ success: false, message: err.message });
  }
};

export const updateOrder = async (req, res) => {
  try {
    const order = await findOrderByIdOrNumber(req.params.id);
    if (!order) return res.status(404).json({ success: false, message: 'Order not found' });

    const items = req.body.items || order.items;
    const subtotal = Math.round(req.body.subtotal !== undefined ? Number(req.body.subtotal) : items.reduce((sum, item) => sum + (Number(item.qty || 1) * Number(item.price || 0)), 0));
    const discountType = req.body.discountType || order.discountType || 'amount';
    const discountValue = req.body.discountValue !== undefined ? Number(req.body.discountValue) : (order.discountValue || 0);
    let discount = 0;
    if (discountType === 'percent') {
      discount = Math.round((subtotal * discountValue) / 100);
    } else {
      discount = req.body.discount !== undefined ? Math.round(Number(req.body.discount)) : Math.round(discountValue || order.discount || 0);
    }
    const extraCharges = Math.round(req.body.extraCharges !== undefined ? Number(req.body.extraCharges) : (order.extraCharges || 0));
    const grandTotal = req.body.grandTotal !== undefined ? Math.round(Number(req.body.grandTotal)) : Math.max(0, Math.round(subtotal - discount + extraCharges));
    
    // Preserve existing payments or calculate from payments array
    let currentPayments = Array.isArray(req.body.payments) ? req.body.payments : (order.payments || []);
    const hasExplicitAdvance = req.body.advancePaid !== undefined || req.body.paidAmount !== undefined;
    let advancePaid = 0;

    if (hasExplicitAdvance) {
      const explicitVal = req.body.advancePaid !== undefined ? Math.round(Number(req.body.advancePaid)) : Math.round(Number(req.body.paidAmount));
      advancePaid = Math.max(0, isNaN(explicitVal) ? 0 : explicitVal);
      if (advancePaid === 0) {
        // Explicitly zeroed out advance payment
        currentPayments = [];
      } else if (currentPayments.length <= 1) {
        currentPayments = [{
          amount: advancePaid,
          mode: req.body.paymentMode || (currentPayments[0]?.mode || 'cash'),
          type: advancePaid >= grandTotal ? 'final' : 'advance',
          date: currentPayments[0]?.date || order.orderDate || order.createdAt || new Date(),
          notes: currentPayments[0]?.notes || (advancePaid >= grandTotal ? 'Full payment' : 'Advance payment'),
          receivedBy: req.user?.name || 'Owner',
        }];
      }
    } else if (currentPayments.length > 0) {
      advancePaid = currentPayments.reduce((s, p) => s + (Number(p.amount) || 0), 0);
    } else {
      advancePaid = Math.round(Number(order.advancePaid || order.paidAmount || 0));
    }

    const wasAlreadyPaid = (order.paymentStatus === 'paid' || (order.balanceDue !== undefined && order.balanceDue <= 0));
    const balanceDue = Math.max(0, grandTotal - advancePaid);
    const paymentStatus = balanceDue <= 0 ? 'paid' : advancePaid > 0 ? 'partial' : 'unpaid';

    const safeBody = stripBlockedOrderFields(req.body);
    Object.assign(order, safeBody, {
      items,
      subtotal,
      discount,
      discountType,
      discountValue,
      extraCharges,
      grandTotal,
      totalAmount: grandTotal,
      advancePaid,
      paidAmount: advancePaid,
      balanceDue,
      pendingAmount: balanceDue,
      paymentStatus,
      payments: currentPayments,
      syncVersion: (order.syncVersion || 0) + 1,
    });

    if (req.body.customerAddress) {
      order.customerAddress = req.body.customerAddress.trim();
      if (order.customerId) {
        await Customer.findByIdAndUpdate(order.customerId, { address: req.body.customerAddress.trim() }).catch(() => {});
      }
    }
    if (req.body.customerMobile) {
      order.customerMobile = req.body.customerMobile.trim();
      order.customerPhone = req.body.customerMobile.trim();
    }

    if (req.body.deliveryDate) {
      order.deliveryDate = new Date(req.body.deliveryDate);
    }

    await order.save();

    let whatsapp = null;
    if (!wasAlreadyPaid && paymentStatus === 'paid') {
      whatsapp = await sendThankYouWhatsAppNotification(order);
    }

    // Auto-create/update measurement entries in Measurement collection for the customer
    if (Array.isArray(items) && order.customerId) {
      for (const item of items) {
        if (item.measurements && typeof item.measurements === 'object' && Object.keys(item.measurements).length > 0) {
          try {
            const cat = item.category || 'topWear';
            const existingMeas = await Measurement.find({
              customerId: order.customerId,
              category: cat,
              isDeleted: false,
            }).sort({ version: -1 });

            const latestVer = existingMeas.length > 0 ? (existingMeas[0].version || 0) : 0;
            const prevVerId = existingMeas.length > 0 ? existingMeas[0]._id : null;

            // Skip creating duplicate measurement versions when nothing actually changed
            const normalizeObj = (obj) => {
              if (!obj) return {};
              const plain = obj instanceof Map ? Object.fromEntries(obj) : (obj.toObject ? obj.toObject() : obj);
              return Object.keys(plain)
                .sort()
                .reduce((acc, k) => {
                  const val = plain[k];
                  if (val !== '' && val !== null && val !== undefined) acc[k] = String(val).trim();
                  return acc;
                }, {});
            };
            const prevFieldsJson = existingMeas.length > 0 ? JSON.stringify(normalizeObj(existingMeas[0].fields)) : '';
            const nextFieldsJson = JSON.stringify(normalizeObj(item.measurements));
            if (prevFieldsJson === nextFieldsJson) continue;

            await Measurement.create({
              shopId: order.shopId || '6a738b5176dab967966f9041',
              customerId: order.customerId,
              category: cat,
              fields: item.measurements,
              version: latestVer + 1,
              previousVersionId: prevVerId,
              recordedBy: req.user?.name || 'owner',
            });
          } catch (mErr) {
            console.warn('[Order Update Measurement Sync Warning]:', mErr.message);
          }
        }
      }
    }

    res.json({ success: true, data: order, ...(whatsapp ? { whatsapp } : {}) });
  } catch (err) {
    console.error('[Order Update Error]:', err);
    res.status(400).json({ success: false, message: err.message });
  }
};

export const markOrderAsPaid = async (req, res) => {
  try {
    const order = await findOrderByIdOrNumber(req.params.id);
    if (!order) return res.status(404).json({ success: false, message: 'Order not found' });

    const grandTotal = order.grandTotal || order.totalAmount || Math.max(0, (order.subtotal || 0) - (order.discount || 0) + (order.extraCharges || 0));
    const totalPaidAlready = Array.isArray(order.payments) && order.payments.length > 0
      ? order.payments.reduce((s, p) => s + (Number(p.amount) || 0), 0)
      : (Number(order.paidAmount) || Number(order.advancePaid) || 0);

    const remainingToPay = Math.max(0, grandTotal - totalPaidAlready);
    const paymentDate = req.body?.paymentDate ? new Date(req.body.paymentDate) : new Date();
    const paymentMode = req.body?.mode || req.body?.paymentMode || 'cash';
    const notes = req.body?.notes || 'Marked as paid in full';

    if (!Array.isArray(order.payments)) {
      order.payments = [];
    }

    // If legacy order had existing paidAmount but no payments array, preserve the baseline payment
    if (order.payments.length === 0 && totalPaidAlready > 0) {
      order.payments.push({
        amount: totalPaidAlready,
        mode: 'cash',
        type: 'advance',
        date: order.orderDate || order.createdAt || new Date(),
        notes: 'Initial recorded payment',
        receivedBy: req.user?.name || 'Owner',
      });
    }

    // Add new payment entry with TODAY'S timestamp (or specified date)
    if (remainingToPay > 0) {
      order.payments.push({
        amount: remainingToPay,
        mode: paymentMode,
        type: 'final',
        date: paymentDate,
        notes,
        receivedBy: req.user?.name || 'Owner',
      });
    }

    const newTotalPaid = order.payments.reduce((s, p) => s + (Number(p.amount) || 0), 0);
    order.paidAmount = newTotalPaid;
    order.advancePaid = order.payments[0]?.amount || newTotalPaid;
    order.balanceDue = Math.max(0, grandTotal - newTotalPaid);
    order.pendingAmount = order.balanceDue;
    order.paymentStatus = order.balanceDue <= 0 ? 'paid' : newTotalPaid > 0 ? 'partial' : 'unpaid';
    order.lastPaymentDate = paymentDate;
    order.syncVersion = (order.syncVersion || 0) + 1;

    await order.save();

    // Trigger Thank You / Payment Received WhatsApp notification from "DARJI"
    const whatsapp = await sendThankYouWhatsAppNotification(order);

    res.json({ success: true, data: order, whatsapp });
  } catch (err) {
    console.error('[Mark Paid Error]:', err);
    res.status(400).json({ success: false, message: err.message });
  }
};

export const markOrderAsUnpaid = async (req, res) => {
  try {
    const order = await findOrderByIdOrNumber(req.params.id);
    if (!order) return res.status(404).json({ success: false, message: 'Order not found' });

    const grandTotal = order.grandTotal || order.totalAmount || Math.max(0, (order.subtotal || 0) - (order.discount || 0) + (order.extraCharges || 0));

    order.payments = [];
    order.paidAmount = 0;
    order.advancePaid = 0;
    order.balanceDue = grandTotal;
    order.pendingAmount = grandTotal;
    order.paymentStatus = 'unpaid';
    order.lastPaymentDate = null;
    order.syncVersion = (order.syncVersion || 0) + 1;

    await order.save();

    res.json({ success: true, data: order });
  } catch (err) {
    console.error('[Mark Unpaid Error]:', err);
    res.status(400).json({ success: false, message: err.message });
  }
};

export const addOrderPayment = async (req, res) => {
  try {
    const order = await findOrderByIdOrNumber(req.params.id);
    if (!order) return res.status(404).json({ success: false, message: 'Order not found' });

    const { amount, mode = 'cash', type = 'partial', date, notes = '', referenceId = '' } = req.body;
    const paymentAmount = Number(amount);
    if (!paymentAmount || paymentAmount <= 0) {
      return res.status(400).json({ success: false, message: 'Valid payment amount is required' });
    }

    if (!Array.isArray(order.payments)) {
      order.payments = [];
    }

    // Legacy migration fallback
    if (order.payments.length === 0 && (order.paidAmount > 0 || order.advancePaid > 0)) {
      const priorPaid = Number(order.paidAmount) || Number(order.advancePaid) || 0;
      order.payments.push({
        amount: priorPaid,
        mode: 'cash',
        type: 'advance',
        date: order.orderDate || order.createdAt || new Date(),
        notes: 'Initial recorded payment',
        receivedBy: 'Owner',
      });
    }

    const paymentDate = date ? new Date(date) : new Date();
    order.payments.push({
      amount: paymentAmount,
      mode,
      type,
      date: paymentDate,
      notes,
      referenceId,
      receivedBy: req.user?.name || 'Owner',
    });

    const grandTotal = order.grandTotal || order.totalAmount || 0;
    const totalPaid = order.payments.reduce((s, p) => s + (Number(p.amount) || 0), 0);
    order.paidAmount = totalPaid;
    order.balanceDue = Math.max(0, grandTotal - totalPaid);
    order.pendingAmount = order.balanceDue;
    order.paymentStatus = order.balanceDue <= 0 ? 'paid' : totalPaid > 0 ? 'partial' : 'unpaid';
    order.lastPaymentDate = paymentDate;
    order.syncVersion = (order.syncVersion || 0) + 1;

    await order.save();

    // If payment clears the entire balance, trigger Thank You / Payment Received WhatsApp notification from "DARJI"
    let whatsapp = null;
    if (order.balanceDue <= 0 || order.paymentStatus === 'paid') {
      whatsapp = await sendThankYouWhatsAppNotification(order);
    }

    res.status(201).json({ success: true, data: order, ...(whatsapp ? { whatsapp } : {}) });
  } catch (err) {
    console.error('[Add Order Payment Error]:', err);
    res.status(400).json({ success: false, message: err.message });
  }
};

export const updateOrderPayment = async (req, res) => {
  try {
    const { id, paymentId } = req.params;
    const order = await findOrderByIdOrNumber(id);
    if (!order) return res.status(404).json({ success: false, message: 'Order not found' });

    if (!Array.isArray(order.payments)) {
      order.payments = [];
    }

    const payment = order.payments.id(paymentId) || order.payments.find(p => String(p._id) === String(paymentId));
    if (!payment) {
      return res.status(404).json({ success: false, message: 'Payment record not found' });
    }

    const { amount, mode, type, date, notes, referenceId } = req.body;
    if (amount !== undefined) payment.amount = Number(amount);
    if (mode !== undefined) payment.mode = mode;
    if (type !== undefined) payment.type = type;
    if (date !== undefined) payment.date = new Date(date);
    if (notes !== undefined) payment.notes = notes;
    if (referenceId !== undefined) payment.referenceId = referenceId;

    const grandTotal = order.grandTotal || order.totalAmount || 0;
    const totalPaid = order.payments.reduce((s, p) => s + (Number(p.amount) || 0), 0);
    order.paidAmount = totalPaid;
    order.balanceDue = Math.max(0, grandTotal - totalPaid);
    order.pendingAmount = order.balanceDue;
    order.paymentStatus = order.balanceDue <= 0 ? 'paid' : totalPaid > 0 ? 'partial' : 'unpaid';
    order.syncVersion = (order.syncVersion || 0) + 1;

    await order.save();

    res.json({ success: true, data: order, message: 'Payment entry updated successfully' });
  } catch (err) {
    console.error('[Update Order Payment Error]:', err);
    res.status(400).json({ success: false, message: err.message });
  }
};

export const deleteOrderPayment = async (req, res) => {
  try {
    const { id, paymentId } = req.params;
    const order = await findOrderByIdOrNumber(id);
    if (!order) return res.status(404).json({ success: false, message: 'Order not found' });

    if (!Array.isArray(order.payments)) {
      order.payments = [];
    }

    order.payments = order.payments.filter(p => String(p._id) !== String(paymentId));

    const grandTotal = order.grandTotal || order.totalAmount || 0;
    const totalPaid = order.payments.reduce((s, p) => s + (Number(p.amount) || 0), 0);
    order.paidAmount = totalPaid;
    order.advancePaid = order.payments[0]?.amount || 0;
    order.balanceDue = Math.max(0, grandTotal - totalPaid);
    order.pendingAmount = order.balanceDue;
    order.paymentStatus = order.balanceDue <= 0 ? 'paid' : totalPaid > 0 ? 'partial' : 'unpaid';
    order.syncVersion = (order.syncVersion || 0) + 1;

    await order.save();

    res.json({ success: true, data: order, message: 'Payment entry removed' });
  } catch (err) {
    console.error('[Delete Order Payment Error]:', err);
    res.status(400).json({ success: false, message: err.message });
  }
};

export const migrateExistingOrderPayments = async (req, res) => {
  try {
    const query = { isDeleted: false };
    if (req.shopId) query.shopId = req.shopId;

    const orders = await Order.find(query);
    let migratedCount = 0;

    for (const order of orders) {
      if ((!order.payments || order.payments.length === 0) && (order.paidAmount > 0 || order.advancePaid > 0)) {
        const amt = Number(order.paidAmount) || Number(order.advancePaid) || 0;
        const pDate = order.orderDate || order.createdAt || new Date();
        order.payments = [{
          amount: amt,
          mode: 'cash',
          type: order.paymentStatus === 'paid' ? 'final' : 'advance',
          date: pDate,
          notes: 'Legacy entry preserved',
          receivedBy: 'Owner',
        }];
        order.lastPaymentDate = pDate;
        await order.save();
        migratedCount++;
      }
    }

    res.json({ success: true, message: `Successfully verified and normalized ${migratedCount} order payment records.` });
  } catch (err) {
    console.error('[Payment Migration Error]:', err);
    res.status(500).json({ success: false, message: err.message });
  }
};

export const updateOrderStatus = async (req, res) => {
  try {
    const { newStatus } = req.body;
    const order = await findOrderByIdOrNumber(req.params.id);

    if (!order) return res.status(404).json({ success: false, message: 'Order not found' });

    order.status = newStatus;
    order.timeline.push({ status: newStatus, timestamp: new Date(), updatedBy: req.user?.name || 'Admin' });
    order.syncVersion = (order.syncVersion || 0) + 1;
    await order.save();

    res.json({ success: true, data: order });
  } catch (err) {
    res.status(400).json({ success: false, message: err.message });
  }
};

export const deleteOrder = async (req, res) => {
  try {
    const idParam = req.params.id;
    let query = {};
    if (mongoose.Types.ObjectId.isValid(idParam)) {
      query = { _id: idParam };
    } else {
      query = { $or: [{ orderNumber: idParam }, { tokenNumber: idParam }] };
    }
    if (req.shopId) query.shopId = req.shopId;

    // Completely remove the order document from the database
    const order = await Order.findOneAndDelete(query);

    if (!order) {
      return res.status(404).json({ success: false, message: 'Order not found' });
    }

    // Recalculate customer stats if customerId exists so deleted advance/pending amounts are cleared
    if (order.customerId) {
      const remainingOrders = await Order.find({ customerId: order.customerId, isDeleted: false });
      const newTotalSpending = remainingOrders.reduce((s, o) => s + (Number(o.grandTotal || o.totalAmount || o.subtotal || 0)), 0);
      const newPendingAmount = remainingOrders.reduce((s, o) => s + (Number(o.pendingAmount !== undefined ? o.pendingAmount : (o.balanceDue !== undefined ? o.balanceDue : 0))), 0);
      await Customer.findByIdAndUpdate(order.customerId, {
        totalSpending: newTotalSpending,
        pendingAmount: newPendingAmount,
      }).catch(() => {});
    }

    res.json({
      success: true,
      message: `Order #${order.tokenNumber || order.orderNumber} deleted successfully from database`,
      data: order,
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};
