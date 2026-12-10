import { MainApp } from './pages/MainApp'
import { ToastProvider } from './components/Toast'
import { CentralNotificationBridge } from './features/central'
import { StartupPrepareGate } from './components/StartupPrepareGate'
import { useTheme } from './hooks/useTheme'
import { TiangongStarsRoot } from './plugin-host/TiangongStarsRoot'

function App() {
  // 初始化主题（确保 dark class 在页面加载时立即应用）
  useTheme();

  return (
    <ToastProvider>
      <TiangongStarsRoot>
        <CentralNotificationBridge />
        <StartupPrepareGate>
          <MainApp />
        </StartupPrepareGate>
      </TiangongStarsRoot>
    </ToastProvider>
  )
}

export default App
