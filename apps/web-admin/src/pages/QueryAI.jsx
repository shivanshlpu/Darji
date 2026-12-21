import { useState } from 'react';
import { Send, Bot, User, Cpu, ArrowRight, Printer, FileText, RotateCcw } from 'lucide-react';
import useAppStore from '../store/appStore';
import useCustomerStore from '../store/customerStore';
import useSettingsStore from '../store/settingsStore';
import { processLocalQuery } from '../services/queryAI';
import { printSalesReportHTML } from '../../../../shared/utils/generateInvoice';
import './QueryAI.css';

const DEFAULT_SUGGESTIONS = [
  'Aaj ka sales kitna hai?',
  'Aaj ka net profit dikhao',
  'Aaj ka total kharcha dekho',
  'Kal ka sales aur profit',
  'Is hafte ka profit',
  'Sales report PDF download',
  'Pending payments dikhao',
  'Dukaan mein kitne ready kapde hain',
];

const INITIAL_BOT_MESSAGE = () => ({
  sender: 'bot',
  message: 'Namaste! Main aapka DARJI Assistant hoon. Dukaan ki sales, profit, pending payments ya customer naap se juda koi bhi sawal poochhein (Hindi / English).',
  details: null,
  suggestions: DEFAULT_SUGGESTIONS,
  timestamp: new Date(),
});

export default function QueryAI() {
  const { orders, expenses } = useAppStore();
  const { customers } = useCustomerStore();
  const { shopInfo } = useSettingsStore();

  const [input, setInput] = useState('');
  const [chatHistory, setChatHistory] = useState([INITIAL_BOT_MESSAGE()]);

  const handleSend = (textToSend) => {
    const query = textToSend || input;
    if (!query.trim()) return;

    const userMsg = {
      sender: 'user',
      message: query,
      timestamp: new Date(),
    };

    const response = processLocalQuery(query, { orders, expenses, customers, shopInfo });

    const botMsg = {
      sender: 'bot',
      message: response.message,
      details: response.details,
      reportData: response.reportData || null,
      suggestions: response.suggestions || DEFAULT_SUGGESTIONS,
      timestamp: new Date(),
    };

    setChatHistory(prev => [...prev, userMsg, botMsg]);
    if (!textToSend) setInput('');
  };

  const handleKeyDown = (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      handleSend();
    }
  };

  const handleReset = () => {
    setChatHistory([INITIAL_BOT_MESSAGE()]);
    setInput('');
  };

  const handleDownloadReportPDF = (reportData) => {
    if (!reportData) return;
    printSalesReportHTML(reportData);
  };

  return (
    <div className="query-ai">
      <div className="query-ai__banner">
        <div className="query-ai__banner-info">
          <div className="query-ai__banner-icon-wrap">
            <Cpu size={20} />
          </div>
          <div>
            <h3>DARJI Business Assistant</h3>
            <p>Offline query engine · Zero API bandwidth · Instant sales, order & payment answers</p>
          </div>
        </div>
        <div className="query-ai__banner-actions">
          <span className="query-ai__badge">
            <span className="query-ai__badge-dot" /> Local Engine
          </span>
          {chatHistory.length > 1 && (
            <button type="button" className="query-ai__reset-btn" onClick={handleReset} title="New chat">
              <RotateCcw size={14} /> Clear
            </button>
          )}
        </div>
      </div>

      <div className="query-ai__chat-card">
        <div className="query-ai__chat-history">
          {chatHistory.map((msg, index) => (
            <div key={index} className={`query-ai__message query-ai__message--${msg.sender} animate-fade-in-up`}>
              <div className="query-ai__avatar">
                {msg.sender === 'bot' ? <Bot size={16} /> : <User size={16} />}
              </div>
              <div className="query-ai__content">
                <div className="query-ai__bubble">
                  <p>{msg.message}</p>

                  {msg.details && (
                    <div className="query-ai__details">
                      {msg.details.map((d, i) => (
                        <div key={i} className="query-ai__detail-row">
                          <span className="query-ai__detail-label">{d.label}</span>
                          <span className="query-ai__detail-value">{d.value}</span>
                        </div>
                      ))}
                    </div>
                  )}

                  {msg.reportData && (
                    <div className="query-ai__report-action">
                      <button
                        type="button"
                        className="query-ai__pdf-btn"
                        onClick={() => handleDownloadReportPDF(msg.reportData)}
                      >
                        <Printer size={14} />
                        <FileText size={14} />
                        <span>Download / Print Sales Report (PDF)</span>
                      </button>
                    </div>
                  )}
                </div>

                {msg.suggestions && msg.suggestions.length > 0 && (
                  <div className="query-ai__suggestions">
                    {msg.suggestions.map((sug, i) => (
                      <button key={i} type="button" className="query-ai__sug-btn" onClick={() => handleSend(sug)}>
                        <span>{sug}</span>
                        <ArrowRight size={12} />
                      </button>
                    ))}
                  </div>
                )}
                <span className="query-ai__time">
                  {msg.timestamp.toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' })}
                </span>
              </div>
            </div>
          ))}
        </div>

        <div className="query-ai__input-bar">
          <input
            type="text"
            placeholder="Ask about sales, profit, pending payments, ready orders, or customer measurements..."
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={handleKeyDown}
            className="query-ai__input"
          />
          <button
            type="button"
            className="query-ai__send-btn"
            onClick={() => handleSend()}
            disabled={!input.trim()}
            aria-label="Send query"
          >
            <Send size={16} />
          </button>
        </div>
      </div>
    </div>
  );
}
