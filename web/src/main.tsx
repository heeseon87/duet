import { createRoot } from 'react-dom/client'
import '@fontsource-variable/jetbrains-mono'
import './styles/base.css'
import './styles/agent.css'
import './styles/review.css'
import './styles/canvas.css'
import './styles/side.css'
import './styles/crayon.css'
import { App } from './App.tsx'
import { watchScrolling } from './lib/ScrollRail.tsx'
import { lockGrainToDevicePixels } from './lib/grain.ts'

watchScrolling()
lockGrainToDevicePixels()
createRoot(document.getElementById('root')!).render(<App />)
