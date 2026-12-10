import { NavLink } from 'react-router-dom';
import { usePlayer } from '../App.jsx';

function Navbar() {
  const { theme, toggleTheme } = usePlayer();

  return (
    <nav className="navbar">
      <NavLink to="/" className="navbar-brand">
        {/* Logo: a sound wave sliced through — a podcast, cut. Also the favicon. */}
        <img src="/favicon.svg" alt="" className="navbar-logo" />
        <h1>PodCut</h1>
      </NavLink>
      <div className="navbar-links">
        <div className="nav-segments" role="navigation" aria-label="Sections">
        <NavLink to="/" className={({ isActive }) => `nav-link ${isActive ? 'active' : ''}`} end>
          <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
            <circle cx="9" cy="9" r="6" />
            <path d="M13.5 13.5L17 17" />
          </svg>
          Search
        </NavLink>
        <NavLink to="/favorites" className={({ isActive }) => `nav-link ${isActive ? 'active' : ''}`}>
          <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
            <path d="M10 4.5l1.5 3 3.5.5-2.5 2.5.5 3.5L10 12.5l-3 1.5.5-3.5-2.5-2.5 3.5-.5L10 4.5z" />
          </svg>
          Favorites
        </NavLink>
        <NavLink to="/settings" className={({ isActive }) => `nav-link ${isActive ? 'active' : ''}`}>
          <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
            <circle cx="10" cy="10" r="2.5" />
            <path d="M10 2.5v2M10 15.5v2M2.5 10h2M15.5 10h2M4.7 4.7l1.4 1.4M13.9 13.9l1.4 1.4M4.7 15.3l1.4-1.4M13.9 6.1l1.4-1.4" />
          </svg>
          Settings
        </NavLink>
        </div>
        <button className="nav-link theme-toggle" onClick={toggleTheme} title={theme === 'dark' ? 'Switch to light mode' : 'Switch to dark mode'} aria-label={theme === 'dark' ? 'Switch to light mode' : 'Switch to dark mode'}>
          {theme === 'dark' ? (
            <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
              <circle cx="10" cy="10" r="4" />
              <path d="M10 2v2M10 16v2M2 10h2M16 10h2M4.93 4.93l1.41 1.41M13.66 13.66l1.41 1.41M4.93 15.07l1.41-1.41M13.66 6.34l1.41-1.41" />
            </svg>
          ) : (
            <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
              <path d="M17 11.5A7.5 7.5 0 118.5 3a5.5 5.5 0 008.5 8.5z" />
            </svg>
          )}
        </button>
      </div>
    </nav>
  );
}

export default Navbar;

