import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { Capacitor } from '@capacitor/core'
import { Installation } from './platform/Installation.tsx'
import { Workbench } from './views/Workbench.tsx'

const root = document.getElementById('root')
if (!root) throw new Error('Missing root')
createRoot(root).render(<StrictMode>
  {Capacitor.getPlatform() === 'android' ? <Installation /> : <Workbench />}
</StrictMode>)
