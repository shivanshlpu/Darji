export const API_BASE = import.meta.env.VITE_API_BASE_URL || 'https://darji-0iam.onrender.com/api/v1';

// Lightweight pub/sub so the live status store reacts immediately to real API calls
const statusListeners = new Set();
export function subscribeBackendStatus(listener) {
  statusListeners.add(listener);
  return () => statusListeners.delete(listener);
}

function emitBackendStatus(isOnline, reason = null) {
  statusListeners.forEach((fn) => {
    try {
      fn({ isOnline, reason, timestamp: Date.now() });
    } catch {
      // Ignore subscriber errors so API calls aren't disrupted
    }
  });
}

function isServerUnreachableError(err) {
  if (!err || err.name === 'AbortError') return false;
  const msg = String(err.message || '').toLowerCase();
  return (
    msg.includes('failed to fetch') ||
    msg.includes('networkerror') ||
    msg.includes('load failed') ||
    msg.includes('network request failed') ||
    msg.includes('err_connection')
  );
}

const GATEWAY_DOWN_STATUSES = new Set([502, 503, 504]);

export async function checkBackendHealth(timeoutMs = 15000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const res = await fetch(`${API_BASE}/health`, {
      method: 'GET',
      cache: 'no-store',
      signal: controller.signal,
    });

    if (res.ok) {
      return { ok: true, status: res.status, error: null };
    }
    if (GATEWAY_DOWN_STATUSES.has(res.status)) {
      return { ok: false, status: res.status, error: `Server unavailable (HTTP ${res.status})` };
    }
    // Any other HTTP response means the backend process is reachable
    return { ok: true, status: res.status, error: null };
  } catch (err) {
    const error =
      err?.name === 'AbortError'
        ? 'Health check timed out'
        : err?.message || 'Unable to reach backend server';
    return { ok: false, status: 0, error };
  } finally {
    clearTimeout(timer);
  }
}

async function request(endpoint, options = {}) {
  const userStr = localStorage.getItem('darji_user');
  const token = localStorage.getItem('darji_token');

  const headers = {
    'Content-Type': 'application/json',
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
    ...options.headers,
  };

  try {
    const res = await fetch(`${API_BASE}${endpoint}`, {
      ...options,
      headers,
    });

    if (GATEWAY_DOWN_STATUSES.has(res.status)) {
      const msg = `Server unavailable (HTTP ${res.status})`;
      emitBackendStatus(false, msg);
      throw new Error(msg);
    }

    // Backend responded over HTTP, so it is alive
    emitBackendStatus(true, null);

    const data = await res.json();
    if (!res.ok) {
      const apiErr = new Error(data.error || data.message || 'API request failed');
      apiErr.status = res.status;
      throw apiErr;
    }
    return data;
  } catch (err) {
    if (isServerUnreachableError(err)) {
      emitBackendStatus(false, err.message || 'Failed to fetch');
    }
    console.warn(`[API Client Fallback] ${endpoint}:`, err.message);
    throw err;
  }
}

export const api = {
  // Auth
  login: (phone, password) => request('/auth/login', { method: 'POST', body: JSON.stringify({ phone, password }) }),
  updatePassword: (currentPassword, newPassword) => request('/auth/change-password', { method: 'POST', body: JSON.stringify({ currentPassword, newPassword }) }),

  // Dashboard
  getDashboard: () => request('/dashboard/summary'),

  // Customers
  getCustomers: (params = {}) => {
    const query = new URLSearchParams(params).toString();
    return request(`/customers${query ? `?${query}` : ''}`);
  },
  createCustomer: (data) => request('/customers', { method: 'POST', body: JSON.stringify(data) }),
  updateCustomer: (id, data) => request(`/customers/${id}`, { method: 'PUT', body: JSON.stringify(data) }),
  deleteCustomer: (id) => request(`/customers/${id}`, { method: 'DELETE' }),
  bulkDeleteCustomers: (ids) => request('/customers/bulk-delete', { method: 'POST', body: JSON.stringify({ ids }) }),

  // Measurements
  getMeasurements: (customerId) => request(`/customers/${customerId}/measurements`),
  createMeasurement: (data) => request('/measurements', { method: 'POST', body: JSON.stringify(data) }),

  // Orders
  getOrders: (params = {}) => {
    const query = new URLSearchParams(params).toString();
    return request(`/orders${query ? `?${query}` : ''}`);
  },
  createOrder: (data) => request('/orders', { method: 'POST', body: JSON.stringify(data) }),
  updateOrder: (id, data) => request(`/orders/${id}`, { method: 'PUT', body: JSON.stringify(data) }),
  deleteOrder: (id) => request(`/orders/${id}`, { method: 'DELETE' }),
  markOrderAsPaid: (id, data = {}) => request(`/orders/${id}/mark-paid`, { method: 'POST', body: JSON.stringify(data) }),
  markOrderAsUnpaid: (id, data = {}) => request(`/orders/${id}/mark-unpaid`, { method: 'POST', body: JSON.stringify(data) }),
  updateOrderStatus: (id, newStatus) => request(`/orders/${id}/status`, { method: 'PATCH', body: JSON.stringify({ newStatus }) }),
  migrateOrderPayments: () => request('/orders/migrate-payments', { method: 'POST' }),

  // Payments
  addPayment: (orderId, data) => request(`/orders/${orderId}/payments`, { method: 'POST', body: JSON.stringify(data) }),
  updatePayment: (orderId, paymentId, data) => request(`/orders/${orderId}/payments/${paymentId}`, { method: 'PUT', body: JSON.stringify(data) }),
  deletePayment: (orderId, paymentId) => request(`/orders/${orderId}/payments/${paymentId}`, { method: 'DELETE' }),

  // Invoices
  createInvoice: (orderId, data) => request(`/orders/${orderId}/invoice`, { method: 'POST', body: JSON.stringify(data) }),

  // Expenses
  getExpenses: (params = {}) => {
    const query = new URLSearchParams(params).toString();
    return request(`/expenses${query ? `?${query}` : ''}`);
  },
  createExpense: (data) => request('/expenses', { method: 'POST', body: JSON.stringify(data) }),
  deleteExpense: (id) => request(`/expenses/${id}`, { method: 'DELETE' }),

  // Cashbook
  getCashbook: (date) => request(`/cashbook/${date}`),
  closeCashbook: (date, data) => request(`/cashbook/${date}/close`, { method: 'POST', body: JSON.stringify(data) }),

  // Query AI
  askQueryAI: (text) => request('/query-ai/ask', { method: 'POST', body: JSON.stringify({ text }) }),

  // Settings & System
  getShopSettings: () => request('/settings/shop'),
  updateShopSettings: (data) => request('/settings/shop', { method: 'PUT', body: JSON.stringify(data) }),
  clearEntryData: () => request('/system/clear-entry-data', { method: 'POST' }),
  triggerCloudBackup: () => request('/system/backup', { method: 'POST' }),

  // WhatsApp Backend Integration
  getWhatsAppStatus: (qrHash) =>
    request(`/whatsapp/status${qrHash ? `?qrHash=${encodeURIComponent(qrHash)}` : ''}`),
  disconnectWhatsApp: () => request('/whatsapp/disconnect', { method: 'POST' }),
  reconnectWhatsApp: () => request('/whatsapp/reconnect', { method: 'POST' }),
  sendWhatsAppTest: (data) => request('/whatsapp/test', { method: 'POST', body: JSON.stringify(data) }),
  sendWhatsAppInvoicePDF: (data) => request('/whatsapp/send-invoice-pdf', { method: 'POST', body: JSON.stringify(data) }),
  sendPaymentReminderWhatsApp: (data) => request('/whatsapp/send-payment-reminder', { method: 'POST', body: JSON.stringify(data) }),
};

export const apiClient = api;
export default api;
