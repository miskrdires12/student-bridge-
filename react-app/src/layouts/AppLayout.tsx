import React, { useState, useEffect } from 'react';
import { Outlet, useLocation, useNavigate, Navigate } from 'react-router-dom';
import { Header } from '@/components/Header';
import { Sidebar } from '@/components/Sidebar';
import { OwnerGuardRoot } from '@/components/OwnerGate';
import { UserRole } from '@/types';
import { getCurrentUser, setCurrentUser, getOrCreateDeviceId, getAuthHeaders, msUntilSessionEnd, endExpiredSession } from '@/lib/store';
import { LockKeyhole, LogOut } from 'lucide-react';

export const AppLayout: React.FC = () => {
  const location = useLocation();
  const navigate = useNavigate();
  const [mobileSidebarOpen, setMobileSidebarOpen] = useState(false);
  const [desktopSidebarOpen, setDesktopSidebarOpen] = useState(true);
  const [isDesktopViewport, setIsDesktopViewport] = useState(
    () => typeof window !== 'undefined' && window.innerWidth >= 1024
  );
  const user = getCurrentUser();
  const deviceId = getOrCreateDeviceId();
  const [systemLocked, setSystemLocked] = useState(false);
  const [lockReason, setLockReason] = useState('');

  useEffect(() => {
    let active = true;
    const checkSystemAccess = async () => {
      try {
        const response = await fetch('/api/system/status', {
          headers: getAuthHeaders(),
          cache: 'no-store',
        });
        const status = await response.json().catch(() => ({}));
        if (!active || !response.ok) return;
        setSystemLocked(status.locked === true && status.ownerAccess !== true);
        setLockReason(String(status.reason || ''));
      } catch {
        // A station that cannot reach the edge keeps its workspace: the edge is what refuses a write
        // during a freeze, and this screen only explains why nothing is saving.
      }
    };
    void checkSystemAccess();
    const timer = window.setInterval(checkSystemAccess, 60000);
    const onOwnerState = (event: Event) => {
      const detail = (event as CustomEvent<{ frozen?: boolean }>).detail;
      setSystemLocked(Boolean(detail && detail.frozen));
    };
    window.addEventListener('owner_state', onOwnerState);
    return () => {
      active = false;
      window.clearInterval(timer);
      window.removeEventListener('owner_state', onOwnerState);
    };
  }, [user?.email]);

  useEffect(() => {
    // The owner's window closes after 2 h 50 min. Nothing is fetched here: the browser already knows
    // when its own signed session stops being honoured, and this only moves the operator back to the
    // sign-in page at that moment rather than leaving them in a console that can no longer save.
    const enforceSessionWindow = () => {
      const remaining = msUntilSessionEnd();
      if (remaining === null || remaining > 0) return;
      endExpiredSession();
      navigate('/login', { replace: true });
    };
    enforceSessionWindow();
    const timer = window.setInterval(enforceSessionWindow, 15000);
    return () => window.clearInterval(timer);
  }, [navigate, user?.email]);

  useEffect(() => {
    const onResize = () => {
      const desktop = window.innerWidth >= 1024;
      setIsDesktopViewport(desktop);
      if (desktop) setMobileSidebarOpen(false);
    };
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  const handleToggleSidebar = () => {
    if (!isDesktopViewport) {
      setMobileSidebarOpen(prev => !prev);
    } else {
      setDesktopSidebarOpen(prev => !prev);
    }
  };

  // If not logged in, redirect to login page immediately
  if (!user) {
    return <Navigate to="/login" replace state={{ from: location }} />;
  }

  // Workstation Device Lock Enforcement:
  if (user.boundDeviceId && user.boundDeviceId !== deviceId) {
    setCurrentUser(null);
    return <Navigate to="/login" replace state={{ from: location }} />;
  }

  // Role Access Guard: Only guard super-admin routes for non-super admins
  if (location.pathname.startsWith('/super-admin') && user.role !== 'SUPER_ADMIN') {
    return <Navigate to="/receiver/students" replace />;
  }

  // Derive station from current path
  const getStationFromPath = (path: string): UserRole => {
    if (path.startsWith('/sender')) return 'SENDER';
    if (path.startsWith('/receiver')) return 'RECEIVER';
    if (path.startsWith('/admin')) return 'ADMIN';
    if (path.startsWith('/super-admin')) return 'SUPER_ADMIN';
    return user.role || 'SENDER';
  };

  const [currentStation, setCurrentStation] = useState<UserRole>(() => getStationFromPath(location.pathname));

  useEffect(() => {
    const station = getStationFromPath(location.pathname);
    setCurrentStation(station);
  }, [location.pathname]);

  const handleStationChange = (newStation: UserRole) => {
    setCurrentStation(newStation);
    if (newStation === 'SENDER') navigate('/sender/register');
    else if (newStation === 'RECEIVER') navigate('/receiver/dashboard');
    else if (newStation === 'ADMIN') navigate('/admin/dashboard');
    else if (newStation === 'SUPER_ADMIN') navigate('/super-admin/dashboard');
  };

  return (
    <div className="min-h-screen bg-[#F8FAFC] text-[#0B1118] flex font-sans selection:bg-[#9EE617] selection:text-[#062404] w-full max-w-full transition-colors">
      {/* The lock banner, the passphrase dialog and the shutdown confirmation live above every station. */}
      <OwnerGuardRoot />

      {/* Role-Specific Persistent Sidebar */}
      <Sidebar
        currentStation={currentStation}
        mobileOpen={mobileSidebarOpen}
        onCloseMobile={() => setMobileSidebarOpen(false)}
        onClose={() => {
          setMobileSidebarOpen(false);
          setDesktopSidebarOpen(false);
        }}
        desktopOpen={desktopSidebarOpen}
      />

      {/* Main Content Area with Header */}
      <div className={`flex-1 flex flex-col min-w-0 min-h-screen w-full max-w-full transition-colors ${desktopSidebarOpen ? 'lg:pl-64' : 'lg:pl-0'}`}>
        <Header
          currentStation={currentStation}
          onStationChange={handleStationChange}
          onToggleMobileSidebar={handleToggleSidebar}
          isSidebarOpen={isDesktopViewport ? desktopSidebarOpen : mobileSidebarOpen}
        />

        <main className="flex-1 min-w-0 bg-[#F8FAFC] p-3 sm:p-5 lg:p-6 overflow-y-auto overflow-x-hidden w-full max-w-full transition-colors">
          <div className="max-w-[1780px] mx-auto w-full overflow-x-hidden">
            <Outlet />
          </div>
        </main>
      </div>

      {systemLocked && (
        <div className="fixed inset-0 z-[100] flex items-center justify-center bg-[#0B1118]/90 p-5 backdrop-blur-sm" role="alertdialog" aria-modal="true" aria-labelledby="system-access-title">
          <div className="w-full max-w-md rounded-3xl border border-white/10 bg-white p-7 text-center shadow-2xl">
            <div className="mx-auto mb-4 flex h-14 w-14 items-center justify-center rounded-2xl bg-rose-100 text-rose-700">
              <LockKeyhole className="h-7 w-7" />
            </div>
            <h1 id="system-access-title" className="text-xl font-black text-[#0B1118]">System locked</h1>
            <p className="mt-2 text-sm font-medium leading-6 text-[#5C6B51]">
              The owner has shut the system down. Records already sent are held on this station and go
              through on their own when it is lifted. Contact the owner to unlock it.
            </p>
            {lockReason && (
              <p className="mt-2 text-sm font-bold text-rose-700">Reason: {lockReason}</p>
            )}
            <button
              type="button"
              onClick={() => { setCurrentUser(null); navigate('/login', { replace: true }); }}
              className="mt-5 inline-flex items-center gap-2 rounded-xl bg-[#0B1118] px-4 py-2.5 text-xs font-black text-white hover:bg-black"
            >
              <LogOut className="h-4 w-4" /> Sign out
            </button>
          </div>
        </div>
      )}
    </div>
  );
};
