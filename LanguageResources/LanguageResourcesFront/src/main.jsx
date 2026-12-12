import { useState } from 'react'
import { createRoot } from 'react-dom/client'
import './styles.css'

function BrandMark({ small = false }) {
  return (
    <div className={`brand-mark${small ? ' brand-mark--small' : ''}`} aria-hidden="true">
      <span className="brand-star">✦</span>
      <span className="brand-a">A</span>
    </div>
  )
}

function EyeIcon({ open }) {
  return (
    <svg viewBox="0 0 24 24" className="eye-icon" aria-hidden="true">
      <path d="M2.7 12s3.32-5.2 9.3-5.2 9.3 5.2 9.3 5.2-3.32 5.2-9.3 5.2S2.7 12 2.7 12Z" />
      <circle cx="12" cy="12" r="2.25" />
      {!open && <path d="m4 4 16 16" className="eye-slash" />}
    </svg>
  )
}

function GoogleIcon() {
  return <span className="social-g" aria-hidden="true">G</span>
}

function AppleIcon() {
  return <span className="social-apple" aria-hidden="true">●</span>
}

function WechatIcon() {
  return <span className="social-wechat" aria-hidden="true"><i /><i /></span>
}

function FacebookIcon() {
  return <span className="social-facebook" aria-hidden="true">f</span>
}

function App() {
  const [mode, setMode] = useState('login')
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [confirmPassword, setConfirmPassword] = useState('')
  const [showPassword, setShowPassword] = useState(false)
  const [showConfirm, setShowConfirm] = useState(false)
  const [message, setMessage] = useState('')
  const [loading, setLoading] = useState(false)
  const [captchaSent, setCaptchaSent] = useState(false)

  const isRegister = mode === 'register'

  const switchMode = () => {
    setMode(isRegister ? 'login' : 'register')
    setMessage('')
    setEmail('')
    setPassword('')
    setConfirmPassword('')
    setCaptchaSent(false)
  }

  const handleSubmit = (event) => {
    event.preventDefault()
    setMessage('')
    if (!email || !password || (isRegister && !confirmPassword)) {
      setMessage('请先完整填写表单')
      return
    }
    if (isRegister && password !== confirmPassword) {
      setMessage('两次输入的密码不一致')
      return
    }
    setLoading(true)
    window.setTimeout(() => {
      setLoading(false)
      setMessage(isRegister ? '注册成功，欢迎加入沉浸式翻译' : '登录成功，正在进入工作台…')
    }, 650)
  }

  const handleSocial = (name) => {
    setMessage(`${name}登录正在准备中`)
  }

  const handleCaptcha = () => {
    if (!email) {
      setMessage('请先输入邮箱地址')
      return
    }
    setCaptchaSent(true)
    setMessage('验证码已发送，请查收邮箱')
  }

  return (
    <main className="page-shell">
      <section className="auth-card" aria-label={isRegister ? '注册账号' : '登录账号'}>
        <header className="auth-header">
          <BrandMark />
          <h1>Immersive Translate</h1>
        </header>

        <form className="auth-form" onSubmit={handleSubmit} noValidate>
          <label className="field-label" htmlFor="email">{isRegister ? '邮箱地址' : '邮箱'}</label>
          <div className="input-wrap">
            <input
              id="email"
              type="email"
              autoComplete="email"
              placeholder={isRegister ? '请输入您要注册的邮箱' : '请输入您的邮箱'}
              value={email}
              onChange={(event) => setEmail(event.target.value)}
            />
          </div>

          <label className="field-label" htmlFor="password">密码</label>
          <div className="input-wrap">
            <input
              id="password"
              type={showPassword ? 'text' : 'password'}
              autoComplete={isRegister ? 'new-password' : 'current-password'}
              placeholder={isRegister ? '请设置您的密码' : '请输入您的密码'}
              value={password}
              onChange={(event) => setPassword(event.target.value)}
            />
            <button className="icon-button" type="button" onClick={() => setShowPassword(!showPassword)} aria-label={showPassword ? '隐藏密码' : '显示密码'}>
              <EyeIcon open={showPassword} />
            </button>
          </div>

          {isRegister ? (
            <>
              <label className="field-label" htmlFor="confirm-password">确认密码</label>
              <div className="input-wrap">
                <input
                  id="confirm-password"
                  type={showConfirm ? 'text' : 'password'}
                  autoComplete="new-password"
                  placeholder="请再次确认您的密码"
                  value={confirmPassword}
                  onChange={(event) => setConfirmPassword(event.target.value)}
                />
                <button className="icon-button" type="button" onClick={() => setShowConfirm(!showConfirm)} aria-label={showConfirm ? '隐藏确认密码' : '显示确认密码'}>
                  <EyeIcon open={showConfirm} />
                </button>
              </div>
            </>
          ) : (
            <button type="button" className={`captcha-row${captchaSent ? ' is-sent' : ''}`} onClick={handleCaptcha} aria-label="开始验证">
              <span className="captcha-accent" />
              {captchaSent ? '验证邮件已发送' : '点击按钮开始验证'}
            </button>
          )}

          <button className="submit-button" type="submit" disabled={loading}>
            {loading ? '处理中…' : isRegister ? '注册' : '登录'}
          </button>
          {message && <p className="form-message" role="status">{message}</p>}
        </form>

        {!isRegister && (
          <div className="switch-line">
            <span>还没有账户？</span>
            <button className="text-action" type="button" onClick={switchMode}>立即注册</button>
          </div>
        )}

        <div className="divider"><span>或</span></div>

        <div className="social-list">
          <button className="social-button" type="button" onClick={() => handleSocial('Google')}><GoogleIcon />使用 Google 登录</button>
          <button className="social-button" type="button" onClick={() => handleSocial('苹果账号')}><AppleIcon />使用苹果账号登录</button>
          <button className="social-button" type="button" onClick={() => handleSocial('微信')}><WechatIcon />使用微信账号登录</button>
          <button className="social-button" type="button" onClick={() => handleSocial('Facebook')}><FacebookIcon />使用 Facebook 登录</button>
        </div>

        {isRegister ? (
          <div className="switch-line switch-line--bottom">
            <span>已经有账户了？</span>
            <button className="text-action" type="button" onClick={switchMode}>登录</button>
          </div>
        ) : (
          <button className="text-action forgot" type="button" onClick={() => setMessage('重置密码链接将发送到您的邮箱')}>忘记密码?</button>
        )}

        <p className="legal-copy">注册即表示同意 <a href="#terms">服务条款</a> 和 <a href="#privacy">隐私政策</a></p>
      </section>
      <p className="page-note">沉浸式翻译 · 让语言成为连接世界的桥梁</p>
    </main>
  )
}

createRoot(document.getElementById('root')).render(<App />)
