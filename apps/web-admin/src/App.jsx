import { useEffect, lazy, Suspense } from 'react';
import { BrowserRouter, Routes, Route, Navigate } from 'react-router-dom';
import useAuthStore from './store/authStore';
import useThemeStore from './store/themeStore';
import useSettingsStore from './store/settingsStore';
import { ErrorBoundary } from './components/ErrorBoundary';
import AppLayout from './components/layout/AppLayout';
import Login from './pages/Login';

// Route-level code splitting: heavy pages & PDF/chart libs load only when opened
const Dashboard = lazy(() => import('./pages/Dashboard'));
const Customers = lazy(() => import('./pages/Customers'));
const CustomerProfile = lazy(() => import('./pages/CustomerProfile'));
const Orders = lazy(() => import('./pages/Orders'));
const Billing = lazy(() => import('./pages/Billing'));
const Expenses = lazy(() => import('./pages/Expenses'));
const Reports = lazy(() => import('./pages/Reports'));
const QueryAI = lazy(() => import('./pages/QueryAI'));
const SettingsPage = lazy(() => import('./pages/Settings'));

function RouteLoader() {
  return (
    <div
      style={{
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        minHeight: '45vh',
        color: 'var(--text-tertiary)',
        fontSize: '14px',
        fontWeight: 500,
      }}
    >
      Loading...
    </div>
  );
}

function ProtectedRoute({ children }) {
  const { isAuthenticated } = useAuthStore();
  if (!isAuthenticated) return <Navigate to="/login" replace />;
  return children;
}

function PublicRoute({ children }) {
  const { isAuthenticated } = useAuthStore();
  if (isAuthenticated) return <Navigate to="/" replace />;
  return children;
}

export default function App() {
  const { restoreSession } = useAuthStore();
  const { initTheme } = useThemeStore();
  const { fetchSettingsFromDB } = useSettingsStore();

  useEffect(() => {
    restoreSession();
    initTheme();
    if (useAuthStore.getState().isAuthenticated) {
      fetchSettingsFromDB();
    }
  }, []);

  return (
    <ErrorBoundary>
      <BrowserRouter>
        <Suspense fallback={<RouteLoader />}>
          <Routes>
            {/* Public */}
            <Route path="/login" element={
              <PublicRoute><Login /></PublicRoute>
            } />

            {/* Unified Protected App Layout */}
            <Route element={
              <ProtectedRoute><AppLayout /></ProtectedRoute>
            }>
              <Route index element={<Dashboard />} />
              <Route path="customers" element={<Customers />} />
              <Route path="customers/:id" element={<CustomerProfile />} />
              <Route path="orders" element={<Orders />} />
              <Route path="billing" element={<Billing />} />
              <Route path="expenses" element={<Expenses />} />
              <Route path="reports" element={<Reports />} />
              <Route path="query-ai" element={<QueryAI />} />
              <Route path="settings" element={<SettingsPage />} />
            </Route>

            {/* Catch-all */}
            <Route path="*" element={<Navigate to="/" replace />} />
          </Routes>
        </Suspense>
      </BrowserRouter>
    </ErrorBoundary>
  );
}
