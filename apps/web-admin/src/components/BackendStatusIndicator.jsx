import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { ServerOff, RefreshCw, X, CheckCircle2, Wifi } from 'lucide-react';
import useServerStatusStore from '../store/serverStatusStore';
import useLanguageStore from '../store/languageStore';
import { API_BASE } from '../services/apiClient';
import './BackendStatusIndicator.css';

function formatTime(timestamp) {
  if (!timestamp) return '—';
  return new Date(timestamp).toLocaleTimeString('en-IN', {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

export default function BackendStatusIndicator() {
  const {
    status,
    isChecking,
    lastChecked,
    lastOnline,
    lastError,
    showDownPopup,
    startMonitoring,
    checkNow,
    dismissPopup,
  } = useServerStatusStore();
  const { language } = useLanguageStore();
  const [showInfoPopup, setShowInfoPopup] = useState(false);

  const isHi = language === 'hi';

  useEffect(() => {
    const stop = startMonitoring(30000);
    return stop;
  }, [startMonitoring]);

  const handleBadgeClick = () => {
    if (status === 'offline') {
      // Open alert modal and trigger a fresh check
      setShowInfoPopup(true);
      checkNow({ showPopupIfDown: false });
    } else {
      setShowInfoPopup((prev) => !prev);
      checkNow({ showPopupIfDown: false });
    }
  };

  const handleCloseAll = () => {
    dismissPopup();
    setShowInfoPopup(false);
  };

  const handleRetry = async () => {
    await checkNow({ showPopupIfDown: false });
  };

  const label =
    status === 'online'
      ? isHi ? 'ऑनलाइन' : 'Live'
      : status === 'offline'
      ? isHi ? 'बंद' : 'Down'
      : isHi ? 'जांच...' : 'Checking';

  const tooltip =
    status === 'online'
      ? isHi ? 'बैकएंड सर्वर चालू है (क्लिक करके दोबारा जांचें)' : 'Backend is online (click for details)'
      : status === 'offline'
      ? isHi ? 'बैकएंड सर्वर बंद है! क्लिक करें' : 'Backend is down! Click for details'
      : isHi ? 'बैकएंड की जांच हो रही है...' : 'Checking backend status...';

  const isAlertOpen = showDownPopup || (showInfoPopup && status === 'offline');
  const isOnlinePopupOpen = showInfoPopup && status !== 'offline';

  return (
    <>
      <button
        type="button"
        className={`backend-status backend-status--${status}`}
        onClick={handleBadgeClick}
        title={tooltip}
        aria-label={tooltip}
      >
        <span className={`backend-status__dot backend-status__dot--${status}`} />
        <span className="backend-status__label">{label}</span>
      </button>

      {/* Immediate Down Alert Modal (Portal so it sits above header & modals) */}
      {isAlertOpen &&
        createPortal(
          <div className="backend-modal__overlay" onClick={handleCloseAll}>
            <div
              className="backend-modal backend-modal--danger"
              role="alertdialog"
              aria-modal="true"
              aria-labelledby="backend-down-title"
              onClick={(e) => e.stopPropagation()}
            >
              <button
                type="button"
                className="backend-modal__close"
                onClick={handleCloseAll}
                aria-label="Close"
              >
                <X size={18} />
              </button>

              <div className="backend-modal__icon backend-modal__icon--danger">
                <ServerOff size={32} />
              </div>

              <h3 id="backend-down-title" className="backend-modal__title">
                {isHi ? 'आपका बैकएंड सर्वर बंद हो चुका है!' : 'Your Backend Server is Down!'}
              </h3>

              <p className="backend-modal__message">
                {isHi
                  ? 'अभी बैकएंड सर्वर से संपर्क नहीं हो पा रहा है। जब तक सर्वर दोबारा चालू न हो जाए, डेटा लोड या सेव करने में समस्या आ सकती है।'
                  : 'Unable to reach your backend server right now. Fetching or saving data may fail until the server comes back online.'}
              </p>

              <div className="backend-modal__meta">
                <div className="backend-modal__meta-row">
                  <span>{isHi ? 'स्थिति' : 'Status'}</span>
                  <strong className="backend-modal__text-danger">
                    ● {isHi ? 'बंद (Offline)' : 'Offline'}
                  </strong>
                </div>
                <div className="backend-modal__meta-row">
                  <span>{isHi ? 'आखिरी जांच' : 'Last Checked'}</span>
                  <strong>{formatTime(lastChecked)}</strong>
                </div>
                {lastOnline && (
                  <div className="backend-modal__meta-row">
                    <span>{isHi ? 'आखिरी बार ऑनलाइन' : 'Last Online'}</span>
                    <strong>{formatTime(lastOnline)}</strong>
                  </div>
                )}
                <div className="backend-modal__meta-row">
                  <span>{isHi ? 'कारण' : 'Reason'}</span>
                  <strong className="backend-modal__meta-error">
                    {lastError || 'Failed to fetch'}
                  </strong>
                </div>
                <div className="backend-modal__meta-row">
                  <span>{isHi ? 'सर्वर URL' : 'Server URL'}</span>
                  <strong className="backend-modal__meta-url">{API_BASE}</strong>
                </div>
              </div>

              <div className="backend-modal__actions">
                <button
                  type="button"
                  className="backend-modal__btn backend-modal__btn--primary"
                  onClick={handleRetry}
                  disabled={isChecking}
                >
                  <RefreshCw size={16} className={isChecking ? 'backend-spin' : ''} />
                  <span>
                    {isChecking
                      ? isHi ? 'जांच हो रही है...' : 'Checking...'
                      : isHi ? 'दोबारा जांचें' : 'Retry Now'}
                  </span>
                </button>
                <button
                  type="button"
                  className="backend-modal__btn backend-modal__btn--secondary"
                  onClick={handleCloseAll}
                >
                  {isHi ? 'ठीक है' : 'OK, Got it'}
                </button>
              </div>
            </div>
          </div>,
          document.body
        )}

      {/* Healthy Status Info Modal (only when user clicks the green/amber dot) */}
      {isOnlinePopupOpen &&
        createPortal(
          <div className="backend-modal__overlay" onClick={() => setShowInfoPopup(false)}>
            <div
              className="backend-modal backend-modal--online"
              role="dialog"
              aria-modal="true"
              aria-labelledby="backend-ok-title"
              onClick={(e) => e.stopPropagation()}
            >
              <button
                type="button"
                className="backend-modal__close"
                onClick={() => setShowInfoPopup(false)}
                aria-label="Close"
              >
                <X size={18} />
              </button>

              <div className="backend-modal__icon backend-modal__icon--online">
                {status === 'online' ? <CheckCircle2 size={32} /> : <Wifi size={32} />}
              </div>

              <h3 id="backend-ok-title" className="backend-modal__title">
                {status === 'online'
                  ? isHi ? 'बैकएंड सर्वर चालू है' : 'Backend Server is Live'
                  : isHi ? 'बैकएंड की जांच हो रही है...' : 'Checking Backend Server...'}
              </h3>

              <p className="backend-modal__message">
                {status === 'online'
                  ? isHi
                    ? 'आपका सर्वर सही से काम कर रहा है और डेटा लोड/सेव करने के लिए तैयार है।'
                    : 'Your backend server is responding normally and ready to fetch and save data.'
                  : isHi
                    ? 'सर्वर की लाइव स्थिति की जांच की जा रही है।'
                    : 'Checking live connectivity with your backend server.'}
              </p>

              <div className="backend-modal__meta">
                <div className="backend-modal__meta-row">
                  <span>{isHi ? 'स्थिति' : 'Status'}</span>
                  <strong className={status === 'online' ? 'backend-modal__text-online' : 'backend-modal__text-checking'}>
                    ● {status === 'online' ? (isHi ? 'ऑनलाइन (Live)' : 'Online') : (isHi ? 'जांच...' : 'Checking')}
                  </strong>
                </div>
                <div className="backend-modal__meta-row">
                  <span>{isHi ? 'आखिरी जांच' : 'Last Checked'}</span>
                  <strong>{formatTime(lastChecked)}</strong>
                </div>
                <div className="backend-modal__meta-row">
                  <span>{isHi ? 'सर्वर URL' : 'Server URL'}</span>
                  <strong className="backend-modal__meta-url">{API_BASE}</strong>
                </div>
              </div>

              <div className="backend-modal__actions">
                <button
                  type="button"
                  className="backend-modal__btn backend-modal__btn--primary"
                  onClick={handleRetry}
                  disabled={isChecking}
                >
                  <RefreshCw size={16} className={isChecking ? 'backend-spin' : ''} />
                  <span>
                    {isChecking
                      ? isHi ? 'जांच हो रही है...' : 'Checking...'
                      : isHi ? 'अभी फिर से जांचें' : 'Check Again'}
                  </span>
                </button>
                <button
                  type="button"
                  className="backend-modal__btn backend-modal__btn--secondary"
                  onClick={() => setShowInfoPopup(false)}
                >
                  {isHi ? 'बंद करें' : 'Close'}
                </button>
              </div>
            </div>
          </div>,
          document.body
        )}
    </>
  );
}
