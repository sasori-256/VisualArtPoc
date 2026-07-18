import { Navigate, Route, Routes } from 'react-router-dom'
import Kaikou from './sketches/Kaikou'

function App() {
  return (
    <Routes>
      <Route path="/" element={<Kaikou />} />
      <Route path="*" element={<Navigate to="/" replace />} />
    </Routes>
  )
}

export default App
