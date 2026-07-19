import { Routes, Route, Link, Navigate, NavLink } from 'react-router-dom';
import SelectDrug from './pages/SelectDrug';
import PatientProfile from './pages/PatientProfile';
import ScriptEditor from './pages/ScriptEditor';
import ExportPanel from './pages/ExportPanel';

/**
 * 顶层应用壳。
 *
 * - task 9 已填充 /drug（SelectDrug）与 /patient（PatientProfile）
 * - task 10 填充 /editor（ScriptEditor：5 段 SentenceCard + SourceLinkBadge + 修改痕迹）
 * - task 11 填充 /export（ExportPanel：Markdown / PDF / 纯文本三选一 + 修改痕迹预览 + 下载）
 */
export default function App() {
  return (
    <div className="app-shell">
      <header className="app-header">
        <h1>争议药物医患告知脚本工作台</h1>
        <p className="app-tagline">
          30 秒内生成带证据回链的脚手架 · 强制不出诊疗建议 / 不出剂量 / 不替医生判定
        </p>
      </header>
      <nav className="app-nav" aria-label="主导航">
        <NavLink to="/drug" className={({ isActive }) => (isActive ? 'is-active' : '')}>
          ① 选药
        </NavLink>
        <span className="nav-sep">→</span>
        <NavLink to="/patient" className={({ isActive }) => (isActive ? 'is-active' : '')}>
          ② 患者画像
        </NavLink>
        <span className="nav-sep">→</span>
        <NavLink to="/editor" className={({ isActive }) => (isActive ? 'is-active' : '')}>
          ③ 脚手架编辑
        </NavLink>
        <span className="nav-sep">→</span>
        <NavLink to="/export" className={({ isActive }) => (isActive ? 'is-active' : '')}>
          ④ 导出
        </NavLink>
      </nav>
      <main className="app-main">
        <Routes>
          <Route path="/" element={<Navigate to="/drug" replace />} />
          <Route path="/drug" element={<SelectDrug />} />
          <Route path="/patient" element={<PatientProfile />} />
          <Route path="/editor" element={<ScriptEditor />} />
          <Route
            path="/export"
            element={<ExportPanel />}
          />
          <Route
            path="*"
            element={
              <section>
                <h2>404 · 页面未找到</h2>
                <p>
                  <Link to="/drug">返回选药页</Link>
                </p>
              </section>
            }
          />
        </Routes>
      </main>
      <footer className="app-footer">
        <small>L0 离线 · 不连 HIS / EMR / 医保实时接口</small>
      </footer>
    </div>
  );
}