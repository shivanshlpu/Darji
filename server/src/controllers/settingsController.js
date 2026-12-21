import Shop from '../models/Shop.js';

// Explicit allow-list to block mass-assignment on Shop updates
const SHOP_ALLOWED_FIELDS = [
  'name', 'logoUrl', 'signatureUrl', 'gstNumber', 'address', 'phone',
  'phoneNumbers', 'email', 'reviewLink', 'reviewQrUrl', 'currency',
  'language', 'invoiceSettings', 'termsAndConditions', 'themeMode',
];
function pickShopFields(body = {}) {
  const clean = {};
  for (const field of SHOP_ALLOWED_FIELDS) {
    if (body[field] !== undefined) clean[field] = body[field];
  }
  return clean;
}

export const getShopSettings = async (req, res) => {
  try {
    let shop = null;
    if (req.shopId) {
      shop = await Shop.findById(req.shopId).lean();
    } else {
      shop = await Shop.findOne({ isDeleted: false }).lean();
    }
    if (!shop && !req.shopId) {
      shop = await Shop.create({
        name: 'Darji Premium Tailors',
        phone: '+91 99999 99999',
        email: 'darjithetailoringshop@gmail.com',
        gstNumber: '24AAACD1234E1Z9',
        address: '102, Fashion Market, MG Road, Surat - 395003',
      });
    }
    if (!shop) {
      return res.status(404).json({ success: false, message: 'Shop settings not found' });
    }
    res.json({ success: true, data: shop });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

export const updateShopSettings = async (req, res) => {
  try {
    const safeBody = pickShopFields(req.body);
    let shop = null;
    if (req.shopId) {
      shop = await Shop.findByIdAndUpdate(
        req.shopId,
        { ...safeBody, $inc: { syncVersion: 1 } },
        { new: true }
      );
      if (!shop) {
        return res.status(404).json({ success: false, message: 'Shop not found for this account' });
      }
    } else {
      shop = await Shop.findOneAndUpdate(
        { isDeleted: false },
        { ...safeBody, $inc: { syncVersion: 1 } },
        { new: true, upsert: true }
      );
    }
    res.json({ success: true, data: shop });
  } catch (err) {
    console.error('[Update Settings Error]:', err.message);
    res.status(400).json({ success: false, message: err.message });
  }
};
