import { create } from 'zustand';
import { generateCustomers } from '../data/mockData';
import { api } from '../services/apiClient';

const CACHE_KEY_CUSTOMERS = 'darji_cache_customers';
const CUSTOMERS_FETCH_COOLDOWN_MS = 3 * 60 * 1000; // 3 minutes
let inFlightCustomersFetch = null;

const loadCachedCustomers = () => {
  try {
    const raw = localStorage.getItem(CACHE_KEY_CUSTOMERS);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch (e) {
    return [];
  }
};

const saveCachedCustomers = (data) => {
  try {
    if (Array.isArray(data)) {
      localStorage.setItem(CACHE_KEY_CUSTOMERS, JSON.stringify(data));
    }
  } catch (e) {
    console.warn('[Local Cache Save Warning] customers:', e.message);
  }
};

const initialCustomers = loadCachedCustomers();

const useCustomerStore = create((set, get) => ({
  customers: initialCustomers,
  selectedCustomer: null,
  searchQuery: '',
  activeFilters: { pendingOnly: false },
  sortBy: 'name',
  sortOrder: 'asc',
  lastCustomersFetch: 0,

  // Fetch live from MongoDB Atlas backend (with cooldown + in-flight deduplication)
  fetchCustomersFromDB: async (options = {}) => {
    const force = options === true || Boolean(options?.force);
    const { lastCustomersFetch, customers } = get();
    const isFresh = lastCustomersFetch > 0 && Date.now() - lastCustomersFetch < CUSTOMERS_FETCH_COOLDOWN_MS;
    if (!force && isFresh && customers.length > 0) return;

    if (inFlightCustomersFetch) return inFlightCustomersFetch;

    inFlightCustomersFetch = (async () => {
      try {
        // Request lite projection (omits unused base64 photoUrl to save Render bandwidth)
        const res = await api.getCustomers({ fields: 'lite' });
        if (res && res.success && Array.isArray(res.data)) {
          saveCachedCustomers(res.data);
          set({ customers: res.data, lastCustomersFetch: Date.now() });
        }
      } catch (err) {
        console.warn('Customer store fetch warning:', err.message);
      } finally {
        inFlightCustomersFetch = null;
      }
    })();

    return inFlightCustomersFetch;
  },

  // Search & Filter
  setSearchQuery: (query) => set({ searchQuery: query }),

  setFilter: (key, value) => set(state => ({
    activeFilters: { ...state.activeFilters, [key]: value },
  })),

  clearFilters: () => set({ searchQuery: '', activeFilters: { pendingOnly: false } }),

  setSort: (field) => set(state => ({
    sortBy: field,
    sortOrder: state.sortBy === field && state.sortOrder === 'asc' ? 'desc' : 'asc',
  })),

  getFilteredCustomers: () => {
    const { customers, searchQuery, activeFilters, sortBy, sortOrder } = get();
    let filtered = [...customers];

    if (searchQuery) {
      const q = String(searchQuery || '').toLowerCase();
      filtered = filtered.filter(c =>
        (c.name && typeof c.name === 'string' && c.name.toLowerCase().includes(q)) ||
        (c.mobile && String(c.mobile).includes(q)) ||
        (c.address && typeof c.address === 'string' && c.address.toLowerCase().includes(q))
      );
    }



    if (activeFilters.pendingOnly) {
      filtered = filtered.filter(c => c.pendingAmount > 0);
    }

    filtered.sort((a, b) => {
      let valA = a[sortBy] !== undefined && a[sortBy] !== null ? a[sortBy] : '';
      let valB = b[sortBy] !== undefined && b[sortBy] !== null ? b[sortBy] : '';
      if (typeof valA === 'string') valA = valA.toLowerCase();
      if (typeof valB === 'string') valB = valB.toLowerCase();
      if (valA < valB) return sortOrder === 'asc' ? -1 : 1;
      if (valA > valB) return sortOrder === 'asc' ? 1 : -1;
      return 0;
    });

    return filtered;
  },

  // CRUD
  selectCustomer: (id) => set(state => ({
    selectedCustomer: state.customers.find(c => c._id === id) || null,
  })),

  addCustomer: async (customer) => {
    try {
      const res = await api.createCustomer(customer);
      if (res.success && res.data) {
        set(state => {
          const updated = [res.data, ...state.customers.filter(c => c._id !== res.data._id)];
          saveCachedCustomers(updated);
          return { customers: updated };
        });
        return res.data;
      }
    } catch (err) {
      // Do not silently fake a local save on explicit 4xx validation/client errors
      if (err?.status >= 400 && err?.status < 500) {
        throw err;
      }
      console.warn('API addCustomer fallback:', err.message);
    }

    // Local fallback
    const newCust = {
      ...customer,
      _id: 'id_' + Math.random().toString(36).substr(2, 12),
      totalSpending: 0,
      pendingAmount: 0,
      lastVisit: new Date().toISOString(),
      tags: customer.tags || [],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    set(state => {
      const updated = [newCust, ...state.customers];
      saveCachedCustomers(updated);
      return { customers: updated };
    });
    return newCust;
  },

  updateCustomer: async (id, updates) => {
    try {
      await api.updateCustomer(id, updates);
    } catch (err) {
      console.warn('API updateCustomer fallback:', err.message);
    }
    set(state => {
      const updated = state.customers.map(c => c._id === id ? { ...c, ...updates } : c);
      saveCachedCustomers(updated);
      return { customers: updated };
    });
  },

  deleteCustomer: async (id) => {
    set(state => {
      const updated = state.customers.filter(c => c._id !== id && String(c._id) !== String(id));
      saveCachedCustomers(updated);
      return { customers: updated };
    });
    try {
      await api.deleteCustomer(id);
    } catch (err) {
      console.warn('API deleteCustomer fallback:', err.message);
    }
    await get().fetchCustomersFromDB({ force: true });
  },

  deleteCustomers: async (ids) => {
    if (!Array.isArray(ids) || ids.length === 0) return;
    const idSet = new Set(ids.map(i => String(i)));
    set(state => {
      const updated = state.customers.filter(c => !idSet.has(String(c._id)));
      saveCachedCustomers(updated);
      return { customers: updated };
    });
    try {
      await api.bulkDeleteCustomers(ids);
    } catch (err) {
      console.warn('API bulkDeleteCustomers fallback:', err.message);
      await Promise.all(ids.map(id => api.deleteCustomer(id).catch(() => {})));
    }
    await get().fetchCustomersFromDB({ force: true });
  },

  resetStore: () => {
    inFlightCustomersFetch = null;
    set({
      customers: [],
      selectedCustomer: null,
      searchQuery: '',
      activeFilters: { pendingOnly: false },
      lastCustomersFetch: 0,
    });
  },
}));

export default useCustomerStore;
