import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import { TiangongStarsRoot } from './plugin-host/TiangongStarsRoot'
import { ToastProvider } from './components/Toast'
import { useTheme } from './hooks/useTheme'
import { ConfigApp } from './pages/ConfigApp'

function Root() {
  useTheme();
  return (
    <ToastProvider>
      <TiangongStarsRoot role="config">
        <ConfigApp />
      </TiangongStarsRoot>
    </ToastProvider>
  );
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <Root />
  </StrictMode>,
)
