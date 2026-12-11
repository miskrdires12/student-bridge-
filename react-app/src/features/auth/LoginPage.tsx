import React, { useState } from 'react';
import { useNavigate, useLocation } from 'react-router-dom';
import {
  User, KeyRound, AlertCircle, ShieldCheck, ArrowRight, Eye, EyeOff, Clock
} from 'lucide-react';
import {
  getUsers, setCurrentUser, getOrCreateDeviceId,
  setUserHardwareLock, checkDeviceLock, consumeSessionExpiredNotice
} from '@/lib/store';
import { User as UserType } from '@/types';

export const LoginPage: React.FC = () => {
  const navigate = useNavigate();
  const location = useLocation();

  // Default credentials
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [showPassword, setShowPassword] = useState(false);


  const deviceId = getOrCreateDeviceId();

  // Read once, on the page it sends them to: the workspace did not lose the operator, its window closed.
  const [sessionClosed] = useState(() => consumeSessionExpiredNotice());

  const allUsers = getUsers();

  const handleLogin = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    setError(null);
    setIsSubmitting(true);

    try {
      const term = email.trim().toLowerCase();
      const pwd = password.trim();

      // Fresh user lookup from authoritative in-memory store and localStorage
      const currentUsers = getUsers();
      let user = currentUsers.find(
        u => u.email.toLowerCase() === term || u.username.toLowerCase() === term
      );

      // Handle username-only input without @gmail.com
      if (!user && !term.includes('@')) {
        user = currentUsers.find(
          u => u.email.toLowerCase().startsWith(term + '@') || u.username.toLowerCase() === term
        );
      }

      // Fallback direct check against custom provisioned users
      if (!user) {
        try {
          const custom = JSON.parse(localStorage.getItem('sb_custom_users') || '[]');
          user = custom.find((cu: any) =>
            cu.email.toLowerCase() === term ||
            cu.username.toLowerCase() === term ||
            (!term.includes('@') && cu.email.toLowerCase().startsWith(term + '@'))
          );
        } catch {}
      }

      // A browser copy of the directory is not the account list. If this machine has never seen the
      // account — or still holds a delete marker for it — the edge decides, because the row store does.
      if (!user) {
        try {
          const edgeRes = await fetch('/api/auth/login', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Device-Id': deviceId },
            body: JSON.stringify({ email: term, deviceId, password: pwd })
          });
          const edgeData = await edgeRes.json().catch(() => ({}));
          if (edgeRes.ok && edgeData?.user && edgeData?.token) {
            finishLogin(edgeData.user as UserType, edgeData.token);
            return;
          }
          setError(edgeData?.message || `Account "${term}" is not recognized. Please check your email or username.`);
        } catch {
          setError(`Account "${term}" is not recognized and the server could not be reached.`);
        }
        setIsSubmitting(false);
        return;
      }

      // The station code opens a workstation out of the local registry. Anything the registry does not
      // know — the owner passphrase above all — is put to the edge, which owns that credential.
      const expectedPwd = (user as any).password || '12345678';
      const locallyKnown = pwd === '12345678' || pwd === expectedPwd;

      // Asynchronously query edge auth & 1-device hardware lock
      let edgeAuthPassed = false;
      let tokenReceived: string | undefined = undefined;
      try {
        const edgeRes = await fetch('/api/auth/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Device-Id': deviceId },
          body: JSON.stringify({ email: user.email, deviceId, password: pwd })
        });
        if (edgeRes.status === 403) {
          const errData = await edgeRes.json().catch(() => ({}));
          const bound = errData.boundDeviceId || 'Registered Terminal';
          const msg = errData.message || `Account "${user.email}" is strictly hardware-locked to terminal (${bound}). Only Super Administrators have authority to disconnect or reassign terminals.`;
          setError(msg.startsWith('Access Denied:') ? msg : `Access Denied: ${msg}`);
          setIsSubmitting(false);
          return;
        } else if (edgeRes.status === 401) {
          const errData = await edgeRes.json().catch(() => ({}));
          setError(errData.message || 'Authentication failed: Invalid credentials or account has been removed.');
          setIsSubmitting(false);
          return;
        } else if (edgeRes.ok) {
          const edgeData = await edgeRes.json();
          if (edgeData.token) {
            tokenReceived = edgeData.token;
          }
          if (edgeData.user) {
            user.boundDeviceId = edgeData.user.boundDeviceId || deviceId;
            user.role = edgeData.user.role || user.role;
            edgeAuthPassed = true;
          }
        }
      } catch (e) {
        // Edge offline, continue with local authoritative lock verification
      }

      // Nothing the registry knows and the edge did not confirm may not sign in — the edge refusing, or
      // being out of reach, are the only answers for a credential this station cannot verify by itself.
      if (!edgeAuthPassed && !locallyKnown) {
        setError('Invalid password. Please check your credentials and try again.');
        setIsSubmitting(false);
        return;
      }

      // Strict 1-Email = 1-Device Hardware Lock Policy (Local verification):
      const lockCheck = checkDeviceLock(user, deviceId);
      if (!lockCheck.allowed) {
        setError(
          lockCheck.reason ||
          `Access Denied: Account "${user.email}" is strictly hardware-locked to another workstation. Only Super Administrators have permission to disconnect or reassign devices.`
        );
        setIsSubmitting(false);
        return;
      }

      // Hardware binding: if unbound, or if already bound to this same device, ensure locks and occupations are registered
      if (!user.boundDeviceId || user.boundDeviceId === deviceId) {
        setUserHardwareLock(user.id, deviceId);
        user.boundDeviceId = deviceId;
      }

      finishLogin(user, tokenReceived);
    } catch (err: any) {
      setError(err?.message || 'Authentication failed. Please retry.');
    } finally {
      setIsSubmitting(false);
    }
  };

  const finishLogin = (user: UserType, token?: string | null) => {
    setCurrentUser(user, token);

    // Direct role-specific workspace landing (Senders always go to /sender/register)
    if (user.role === 'SUPER_ADMIN' || user.role === 'ADMIN') {
      navigate('/admin/dashboard', { replace: true });
    } else if (user.role === 'RECEIVER') {
      navigate('/receiver/students', { replace: true });
    } else {
      navigate('/sender/register', { replace: true });
    }
  };

  const identifiedUser = allUsers.find(
    u => u.email.toLowerCase() === email.trim().toLowerCase() ||
         u.username.toLowerCase() === email.trim().toLowerCase() ||
         (!email.includes('@') && u.email.toLowerCase().startsWith(email.trim().toLowerCase() + '@'))
  );

  return (
    <div className="flex flex-col items-center justify-center py-8 px-4 font-sans select-none min-h-[90vh]">
      {/* Silicon Labs Logo Card */}
      <div className="w-16 h-16 rounded-2xl bg-white border border-[#E3EFD7] shadow-[0_4px_16px_rgba(0,0,0,0.04)] flex items-center justify-center p-2.5 mb-3 transition-transform hover:scale-105">
        <img
          src="/logo.png"
          alt="Silicon Labs"
          className="w-11 h-11 object-contain"
          onError={(e) => {
            (e.target as HTMLImageElement).src = '/brand-logo.png';
          }}
        />
      </div>

      {/* Brand Title with Light Lemon Green Accent */}
      <div className="flex items-center gap-1.5 text-2xl font-black text-black tracking-tight font-heading">
        <span>SILICON</span>
        <span className="bg-[#9EE617] text-black text-xs font-black px-2 py-0.5 rounded-md leading-none shadow-sm">
          LABS
        </span>
      </div>

      {/* Subtitle */}
      <p className="text-xs text-slate-500 font-semibold tracking-wide uppercase mt-1 mb-2">
        StudentBridge Terminal
      </p>

      {/* Hardware Station Badge */}
      <div className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-[#FBFDF7] border border-[#E3EFD7] text-[10px] text-[#5C6B51] font-mono">
        <ShieldCheck className="w-3.5 h-3.5 text-[#85E510]" />
        <span>Hardware Station: {deviceId}</span>
      </div>

      {/* Secure Sign-In Card (60% White, 30% Lemon Green Accents, 10% Black Typography) */}
      <div className="w-full max-w-[400px] bg-white rounded-3xl border border-[#DBEDC9] shadow-[0_12px_36px_rgba(0,0,0,0.05)] p-6 sm:p-7 mt-5 relative">
        <div className="mb-5">
          <h2 className="text-lg font-black text-black tracking-tight leading-snug">
            Sign In to Terminal
          </h2>
          <p className="text-xs text-slate-500 font-medium">
            Enter your authorized account email and password
          </p>
        </div>

        {sessionClosed && !error && (
          <div className="mb-4 p-3 rounded-xl bg-slate-50 border border-slate-200 text-slate-600 text-xs flex items-start gap-2">
            <Clock className="w-4 h-4 shrink-0 mt-0.5 text-slate-400" />
            <span className="leading-relaxed font-medium">
              The session window of 2 hours 50 minutes closed. Sign in again to reopen this terminal.
            </span>
          </div>
        )}

        {error && (
          <div className="mb-4 p-3 rounded-xl bg-red-50 border border-red-200 text-red-700 text-xs flex items-start gap-2">
            <AlertCircle className="w-4 h-4 shrink-0 mt-0.5 text-red-500" />
            <span className="leading-relaxed font-medium">{error}</span>
          </div>
        )}

        <form onSubmit={handleLogin} className="space-y-4">
          {/* USERNAME OR EMAIL */}
          <div>
            <div className="flex items-center justify-between mb-1.5">
              <label className="text-[10px] font-bold text-slate-700 uppercase tracking-wider">
                ACCOUNT EMAIL OR USERNAME
              </label>
              {identifiedUser && (
                <span className={`text-[10px] font-black px-2 py-0.5 rounded-full border ${
                  identifiedUser.role === 'SUPER_ADMIN'
                    ? 'bg-purple-100 text-purple-800 border-purple-300'
                    : identifiedUser.role === 'ADMIN'
                    ? 'bg-amber-100 text-amber-800 border-amber-300'
                    : identifiedUser.role === 'RECEIVER'
                    ? 'bg-blue-100 text-blue-800 border-blue-300'
                    : 'bg-[#EAF7DA] text-[#2F5E04] border-[#CDEBB4]'
                }`}>
                  {identifiedUser.role === 'SUPER_ADMIN' ? 'SUPER ADMIN' : identifiedUser.role}
                </span>
              )}
            </div>
            <div className="relative flex items-center">
              <User className="w-4 h-4 text-slate-400 absolute left-3.5 pointer-events-none" />
              <input
                type="text"
                required
                value={email}
                onChange={(e) => {
                  setEmail(e.target.value);
                  setError(null);
                }}
                placeholder="e.g. operator@school.edu"
                className="w-full bg-[#F8FAF9] border border-[#CBD5E1] rounded-xl pl-10 pr-3.5 py-2.5 text-xs sm:text-sm text-black placeholder:text-slate-400 font-medium focus:outline-none focus:border-[#85E510] focus:ring-2 focus:ring-[#85E510]/20 transition-all"
              />
            </div>
          </div>

          {/* PASSWORD — reveal toggle for workstation typing */}
          <div>
            <label className="block text-[10px] font-bold text-slate-700 uppercase tracking-wider mb-1.5">
              PASSWORD
            </label>
            <div className="relative flex items-center">
              <KeyRound className="w-4 h-4 text-slate-400 absolute left-3.5 pointer-events-none" />
              <input
                type={showPassword ? 'text' : 'password'}
                required
                value={password}
                onChange={(e) => {
                  setPassword(e.target.value);
                  setError(null);
                }}
                placeholder="••••••••"
                className="w-full bg-[#F8FAF9] border border-[#CBD5E1] rounded-xl pl-10 pr-11 py-2.5 text-xs sm:text-sm text-black placeholder:text-slate-400 font-medium focus:outline-none focus:border-[#85E510] focus:ring-2 focus:ring-[#85E510]/20 transition-all"
              />
              <button
                type="button"
                onClick={() => setShowPassword(prev => !prev)}
                title={showPassword ? 'Hide password' : 'Show password'}
                aria-label={showPassword ? 'Hide password' : 'Show password'}
                className="absolute right-3 w-7 h-7 flex items-center justify-center rounded-lg text-slate-400 hover:text-slate-700 hover:bg-slate-100 transition-colors cursor-pointer"
              >
                {showPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
              </button>
            </div>
          </div>

          {/* AUTHENTICATE SESSION BUTTON */}
          <button
            type="submit"
            disabled={isSubmitting}
            className="w-full mt-2 py-3 px-4 rounded-xl bg-[#85E510] hover:bg-[#76CF0C] active:bg-[#6DB80A] text-black font-black text-xs uppercase tracking-wider shadow-sm transition-all flex items-center justify-center gap-2 cursor-pointer disabled:opacity-60"
          >
            <span>AUTHENTICATE SESSION</span>
            <ArrowRight className="w-4 h-4 stroke-[2.5]" />
          </button>
        </form>

        <div className="mt-5 pt-4 border-t border-[#EDF4E5] flex items-center justify-between text-[11px] text-slate-500">
          <a
            href="/forgot-password"
            className="text-slate-600 hover:text-black font-semibold hover:underline"
          >
            Forgot Password?
          </a>
          <span className="text-[10px] font-mono text-slate-400">
            v3.2.0 • Secure Auth
          </span>
        </div>
      </div>
    </div>
  );
};
