import React from 'react'
import ReactDOM from 'react-dom/client'
import App from './App'
import './styles.css'
import './workspace.css'
import './navigation.css'
import './requests.css'
import './screenReview.css'
import './journeyDiscovery.css'
import './journeyEdits.css'

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
)
