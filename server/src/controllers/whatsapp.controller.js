import {
  getWhatsappStatus,
  disconnectWhatsapp,
  reconnectWhatsapp,
  sendWhatsappMessage,
} from '../services/whatsapp.service.js';
import WhatsappTemplate from '../models/WhatsappTemplate.js';
import WhatsappLog from '../models/WhatsappLog.js';

export const getStatus = async (req, res) => {
  try {
    const knownQrHash = req.query?.qrHash || null;
    const result = await getWhatsappStatus(knownQrHash);
    res.json(result);
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
};

export const disconnect = async (req, res) => {
  try {
    const result = await disconnectWhatsapp();
    res.json(result);
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
};

export const reconnect = async (req, res) => {
  try {
    const result = await reconnectWhatsapp();
    res.json(result);
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
};

export const sendTestMessage = async (req, res) => {
  try {
    const { mobile, text, mediaPath } = req.body;
    if (!mobile || !text) {
      return res.status(400).json({ success: false, error: 'mobile and text fields are required.' });
    }

    const result = await sendWhatsappMessage(mobile, text, mediaPath, req.user?.id);
    res.json(result);
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
};

export const sendInvoicePDF = async (req, res) => {
  try {
    const { order, orderId, mobile } = req.body;
    let targetOrder = order;

    if (!targetOrder && orderId) {
      const Order = (await import('../models/Order.js')).default;
      targetOrder = await Order.findById(orderId);
    }

    if (!targetOrder) {
      return res.status(400).json({ success: false, error: 'Order data or valid orderId is required.' });
    }

    const targetMobile = mobile || targetOrder.customerPhone || targetOrder.customer?.phone || targetOrder.customerMobile;
    if (!targetMobile) {
      return res.status(400).json({ success: false, error: 'Customer mobile number is required.' });
    }

    const Shop = (await import('../models/Shop.js')).default;
    const { generateInvoicePDF } = await import('../services/pdf.service.js');

    const shopConfig = (req.shopId ? await Shop.findById(req.shopId) : await Shop.findOne()) || {};
    const shopInfo = {
      shopName: shopConfig.name || 'Darji',
      phone: shopConfig.phone || '',
      address: shopConfig.address || '',
      email: shopConfig.email || 'darji.tailoring@gmail.com',
      signatureUrl: shopConfig.signatureUrl || null,
      logoUrl: shopConfig.logoUrl || null,
      terms: Array.isArray(shopConfig.termsAndConditions) ? shopConfig.termsAndConditions.join('\n') : (shopConfig.termsAndConditions || ''),
      termsAndConditions: shopConfig.termsAndConditions,
      reviewLink: shopConfig.reviewLink || '',
      reviewQrUrl: shopConfig.reviewQrUrl || null,
    };

    // Generate or use provided PDF Buffer from frontend browser renderer
    let pdfBuffer;
    if (req.body.pdfBase64 && typeof req.body.pdfBase64 === 'string' && req.body.pdfBase64.trim().length > 500) {
      const base64Data = req.body.pdfBase64.replace(/^data:application\/pdf;base64,/, '');
      const buf = Buffer.from(base64Data, 'base64');
      if (buf.length > 500) {
        pdfBuffer = buf;
      }
    }
    if (!pdfBuffer) {
      console.log('[WhatsApp Controller] Frontend PDF missing or invalid size; generating via server pdfService...');
      pdfBuffer = await generateInvoicePDF(targetOrder, shopInfo);
    }

    const invoiceNo = targetOrder.invoiceNo || targetOrder.orderNumber || `INV-${targetOrder._id?.toString().slice(-6).toUpperCase() || '0001'}`;
    const fileName = `Invoice_${invoiceNo}.pdf`;

    const customerName = targetOrder.customerName || targetOrder.customer?.name || 'Customer';
    const totalAmount = Number(targetOrder.grandTotal || targetOrder.totalAmount || targetOrder.subtotal || targetOrder.amount || 0);
    const advancePaid = Number(targetOrder.paidAmount !== undefined ? targetOrder.paidAmount : (targetOrder.advancePaid !== undefined ? targetOrder.advancePaid : (targetOrder.paid !== undefined ? targetOrder.paid : (targetOrder.advance || 0))));
    const balanceDue = Number(targetOrder.balanceDue !== undefined ? targetOrder.balanceDue : (targetOrder.remaining !== undefined ? targetOrder.remaining : (targetOrder.pendingAmount !== undefined ? targetOrder.pendingAmount : Math.max(0, totalAmount - advancePaid))));

    const shopName = shopConfig.name || 'Darji';
    const shopPhone = shopConfig.phone || shopConfig.ownerMobile || '+919479487828, +917000621972';
    const reviewLink = shopConfig.reviewLink?.trim() || 'https://g.page/r/CVIGyGz2VDeQEBM/review';
    const reviewUrl = /^https?:\/\//i.test(reviewLink) ? reviewLink : `https://${reviewLink}`;

    const captionText = `Namaste ${customerName} ji! 🙏\nAttached is your official PDF Invoice #${invoiceNo} from *${shopName}*.\n\nTotal Amount: ₹${totalAmount.toLocaleString('en-IN')}\n\n⭐ *Rate Your Experience / Leave Feedback:* \n${reviewUrl}\n\nThank you for choosing *${shopName}*!\n📞 Contact: ${shopPhone}`;

    // Send PDF document via WhatsApp Baileys Engine
    const result = await sendWhatsappMessage(targetMobile, captionText, pdfBuffer, req.user?.id, fileName);
    res.json({ success: true, message: `PDF Invoice #${invoiceNo} sent to ${targetMobile}!`, ...result });
  } catch (err) {
    console.error('[WhatsApp Controller] sendInvoicePDF error:', err);
    res.status(500).json({ success: false, error: err.message });
  }
};

export const sendPaymentReminder = async (req, res) => {
  try {
    const { order, orderId, mobile } = req.body;
    let targetOrder = order;

    if (!targetOrder && orderId) {
      const Order = (await import('../models/Order.js')).default;
      targetOrder = await Order.findOne({ $or: [{ _id: orderId.match(/^[0-9a-fA-F]{24}$/) ? orderId : null }, { orderNumber: orderId }, { tokenNumber: orderId }] });
    }

    const targetMobile = mobile || targetOrder?.customerPhone || targetOrder?.customer?.phone || targetOrder?.customerMobile;
    if (!targetMobile) {
      return res.status(400).json({ success: false, error: 'Customer mobile number is required.' });
    }

    const Shop = (await import('../models/Shop.js')).default;
    const shopConfig = (req.shopId ? await Shop.findById(req.shopId).select('name address phone').lean() : await Shop.findOne({ isDeleted: false }).select('name address phone').lean()) || {};
    const customerName = targetOrder?.customerName || targetOrder?.customer?.name || 'Customer';
    const pendingAmount = Number(targetOrder?.balanceDue ?? targetOrder?.remaining ?? targetOrder?.pendingAmount ?? targetOrder?.grandTotal ?? 0);
    const tokenStr = targetOrder?.tokenNumber || targetOrder?.orderNumber || 'Order';
    const shopName = shopConfig.name || 'DARJI';
    const shopAddress = shopConfig.address || '80/LIG 1ST New Housing Board Colony, Shahdol (M.P.) 484001';
    const shopPhone = shopConfig.phone || '+919479487828, +917000621972';

    const text = `🧾 *${shopName.toUpperCase()} — PAYMENT REMINDER* 🧾\n\nNamaste *${customerName} ji*! 🙏\nThis is a gentle reminder regarding your pending balance of *₹${pendingAmount.toLocaleString('en-IN')}* for order *${tokenStr}* at *${shopName}*.\n\nPlease clear the pending amount at your earliest convenience or upon pickup.\n\n📍 Shop Address: ${shopAddress}\n📞 Contact: ${shopPhone}\n\nThank you for choosing *${shopName}*!`;

    const result = await sendWhatsappMessage(targetMobile, text, null, req.user?.id);
    res.json({ success: true, message: `Payment reminder sent to +91 ${targetMobile}!`, ...result });
  } catch (err) {
    console.error('[WhatsApp Controller] sendPaymentReminder error:', err);
    res.status(500).json({ success: false, error: err.message });
  }
};

export const getTemplates = async (req, res) => {
  try {
    let templates = await WhatsappTemplate.find();
    if (templates.length === 0) {
      // Seed initial default templates
      templates = await WhatsappTemplate.create([
        {
          name: 'ORDER_REGISTERED',
          content: '✨ *DARJI — NEW ORDER REGISTERED* ✨\n\nDear *{{customerName}} ji*,\nYour order *{{tokenNumber}}* ({{orderNumber}}) has been registered!\n\n📋 *Register Details*:\n• Items: {{items}}\n\n⏳ Expected Delivery: {{deliveryDays}} Days ({{deliveryDate}})\n\n📍 Address: 80/LIG 1ST New Housing Board Colony, Shahdol (M.P.) 484001\n📞 Contact: +919479487828, +917000621972\n\nThank you for choosing *Darji*!',
          placeholders: ['customerName', 'tokenNumber', 'orderNumber', 'items', 'deliveryDays', 'deliveryDate'],
        },
        {
          name: 'ORDER_READY',
          content: '🧵 *DARJI — ORDER READY FOR PICKUP* 🧵\n\nDear *{{customerName}} ji*,\nYour order *{{tokenNumber}}* is completely ready! Please come to collect it at your earliest convenience.\n\n\n📍 Address: 80/LIG 1ST New Housing Board Colony, Shahdol (M.P.) 484001\n🗺️ Location Map: https://maps.app.goo.gl/wGwLLTRwZU4JuF3AA\n📞 Contact: +919479487828, +917000621972\n\nThank you for choosing *Darji*!',
          placeholders: ['customerName', 'tokenNumber'],
        },
        {
          name: 'INVOICE_BILL',
          content: 'Namaste {{customerName}} ji! 🙏\nAttached is your official PDF Invoice #{{invoiceNo}} from *Darji*.\n\nTotal: ₹{{totalAmount}}\nAdvance Paid: ₹{{advancePaid}}\nBalance Due: ₹{{balanceDue}}\n\n⭐ *Rate Your Experience / Leave Feedback:* \nhttps://g.page/r/CVIGyGz2VDeQEBM/review\n\nThank you for choosing *Darji*!\n📞 Contact: +919479487828, +917000621972',
          placeholders: ['customerName', 'invoiceNo', 'totalAmount', 'advancePaid', 'balanceDue'],
        },
      ]);
    }
    res.json({ success: true, data: templates });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
};

export const saveTemplate = async (req, res) => {
  try {
    const { name, content, placeholders } = req.body;
    if (!name || !content) {
      return res.status(400).json({ success: false, error: 'name and content fields are required.' });
    }

    const template = await WhatsappTemplate.findOneAndUpdate(
      { name },
      { content, placeholders: placeholders || [] },
      { upsert: true, new: true }
    );
    res.json({ success: true, data: template });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
};

export const getLogs = async (req, res) => {
  try {
    const logs = await WhatsappLog.find().sort({ createdAt: -1 }).limit(50);
    res.json({ success: true, data: logs });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
};
