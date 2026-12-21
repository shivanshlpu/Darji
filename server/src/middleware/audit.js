import AuditLog from '../models/AuditLog.js';

const SENSITIVE_KEY_RE = /password|token|secret|hash/i;

function summarizePayload(body, responseData) {
  const changedFields = body && typeof body === 'object' && !Array.isArray(body)
    ? Object.keys(body).filter((k) => !SENSITIVE_KEY_RE.test(k)).slice(0, 25)
    : [];

  const summary = {
    changedFields,
  };

  if (responseData && typeof responseData === 'object') {
    if (responseData.orderNumber) summary.orderNumber = responseData.orderNumber;
    if (responseData.tokenNumber) summary.tokenNumber = responseData.tokenNumber;
    if (responseData.status) summary.status = responseData.status;
    if (responseData.paymentStatus) summary.paymentStatus = responseData.paymentStatus;
  }

  return summary;
}

export const auditLog = (entity, action) => {
  return (req, res, next) => {
    const originalJson = res.json;

    res.json = function (data) {
      if (res.statusCode >= 200 && res.statusCode < 300) {
        AuditLog.create({
          shopId: req.shopId || req.user?.shopId,
          userId: req.user?._id,
          action,
          entity,
          entityId: data?.data?._id ? String(data.data._id) : req.params.id,
          ipAddress: req.ip,
          before: null,
          after: summarizePayload(req.body, data?.data),
        }).catch(err => console.error('AuditLog Error:', err.message));
      }
      return originalJson.call(this, data);
    };

    next();
  };
};
