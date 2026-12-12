import { createRoot } from 'react-dom/client';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { PluginPopout } from '@/components/PluginPopout';
import { TiangongStarsRoot } from '@/plugin-host/TiangongStarsRoot';
import './index.css';

createRoot(document.getElementById('root')!).render(
  <TiangongStarsRoot role="popout">
    <PluginPopout label={getCurrentWindow().label} />
  </TiangongStarsRoot>,
);
