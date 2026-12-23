import {createRoot} from 'react-dom/client';
import App from './App.tsx';
import InstallAppPrompt from './components/InstallAppPrompt.tsx';
import './index.css';

if ('serviceWorker' in navigator && import.meta.env.PROD) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js', {scope: '/'})
      .catch((error) => console.error('[15D OCC] Service worker registration failed:', error));
  });
}

createRoot(document.getElementById('root')!).render(
  <>
    <App />
    <InstallAppPrompt />
  </>,
);
