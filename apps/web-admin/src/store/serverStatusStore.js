import { create } from 'zustand';
import { checkBackendHealth, subscribeBackendStatus } from '../services/apiClient';

let pollTimer = null;
let unsubscribeApi = null;
let handleCheckIfVisible = null;
let handleBrowserOffline = null;
let handleBrowserOnline = null;
let listenersBound = false;
let activeMonitors = 0;

function teardownMonitoring() {
  activeMonitors = Math.max(0, activeMonitors - 1);
  if (activeMonitors !== 0) return;

  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
  if (unsubscribeApi) {
    unsubscribeApi();
    unsubscribeApi = null;
  }
  if (listenersBound && typeof window !== 'undefined') {
    window.removeEventListener('focus', handleCheckIfVisible);
    window.removeEventListener('online', handleBrowserOnline);
    window.removeEventListener('offline', handleBrowserOffline);
    document.removeEventListener('visibilitychange', handleCheckIfVisible);
    listenersBound = false;
  }
}

const useServerStatusStore = create((set, get) => ({
  status: 'checking', // 'checking' | 'online' | 'offline'
  isChecking: false,
  lastChecked: null,
  lastOnline: null,
  lastError: null,
  consecutiveFailures: 0,
  showDownPopup: false,

  markOnline: () => {
    const now = Date.now();
    set({
      status: 'online',
      lastChecked: now,
      lastOnline: now,
      lastError: null,
      consecutiveFailures: 0,
      showDownPopup: false,
    });
  },

  markOffline: (reason = 'Unable to reach backend server', forcePopup = false) => {
    const prev = get().status;
    // Only auto-open blocking popup when transitioning from confirmed 'online' -> 'offline', or on live user action failure
    const shouldPopup = forcePopup || prev === 'online';
    set((state) => ({
      status: 'offline',
      lastChecked: Date.now(),
      lastError: reason,
      showDownPopup: shouldPopup ? true : state.showDownPopup,
    }));
  },

  checkNow: async (options = {}) => {
    const { showPopupIfDown = false, immediate = false } = options;
    if (get().isChecking) return;

    set({ isChecking: true });
    const result = await checkBackendHealth();
    set({ isChecking: false });

    if (result.ok) {
      get().markOnline();
    } else {
      const nextFailures = get().consecutiveFailures + 1;
      set({ consecutiveFailures: nextFailures, lastChecked: Date.now(), lastError: result.error });
      // Require 2 consecutive failures for background polls to avoid false alarms on brief blips / cold starts
      if (immediate || showPopupIfDown || nextFailures >= 2 || get().status === 'checking') {
        get().markOffline(result.error, showPopupIfDown);
      }
    }
  },

  dismissPopup: () => set({ showDownPopup: false }),
  openPopup: () => set({ showDownPopup: true }),

  startMonitoring: (intervalMs = 20000) => {
    activeMonitors += 1;

    if (activeMonitors === 1) {
      // React immediately to any live API request failing or succeeding
      unsubscribeApi = subscribeBackendStatus(({ isOnline, reason }) => {
        if (isOnline) {
          get().markOnline();
        } else {
          // Force popup on live user action failure so they immediately know it's the backend
          get().markOffline(reason || 'Failed to fetch', true);
        }
      });

      handleCheckIfVisible = () => {
        if (document.visibilityState === 'visible') {
          get().checkNow();
        }
      };

      handleBrowserOffline = () => {
        get().markOffline('No internet connection or backend unreachable', true);
      };

      handleBrowserOnline = () => {
        get().checkNow();
      };

      if (!listenersBound && typeof window !== 'undefined') {
        window.addEventListener('focus', handleCheckIfVisible);
        window.addEventListener('online', handleBrowserOnline);
        window.addEventListener('offline', handleBrowserOffline);
        document.addEventListener('visibilitychange', handleCheckIfVisible);
        listenersBound = true;
      }

      // Run initial check immediately
      get().checkNow();

      // Periodic health polling while tab is open & visible
      pollTimer = setInterval(handleCheckIfVisible, intervalMs);
    }

    return teardownMonitoring;
  },
}));

export default useServerStatusStore;
