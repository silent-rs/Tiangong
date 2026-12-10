import { createRoot } from 'react-dom/client';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { PluginPopout } from '@/components/PluginPopout';
import './index.css';

createRoot(document.getElementById('root')!).render(<PluginPopout label={getCurrentWindow().label} />);
