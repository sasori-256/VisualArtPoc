import { Navigate, NavLink, Route, Routes } from 'react-router-dom'
import DeepSeaPlankton from './sketches/DeepSeaPlankton'
import Kaikou from './sketches/Kaikou'

function App() {
  return (
    <>
      <nav className="nav">
        <NavLink to="/kaikou" className="nav-link">
          海溝
        </NavLink>
        <NavLink to="/plankton" className="nav-link">
          プランクトン
        </NavLink>
      </nav>
      <Routes>
        <Route path="/" element={<Navigate to="/kaikou" replace />} />
        <Route path="/kaikou" element={<Kaikou />} />
        <Route path="/plankton" element={<DeepSeaPlankton />} />
      </Routes>
    </>
  )
}

export default App
