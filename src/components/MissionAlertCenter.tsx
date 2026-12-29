import React, { useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, BellRing, Volume2, VolumeX } from 'lucide-react';
import { occApi, type MissionOrmHeartbeat } from '../lib/api';

function decodeVapidKey(value: string): ArrayBuffer {
  const padding = '='.repeat((4 - value.length % 4) % 4);
  const raw = window.atob((value + padding).replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from(raw, (character) => character.charCodeAt(0)).buffer as ArrayBuffer;
}

function playMissionChime(context: AudioContext) {
  const start = context.currentTime;
  const oscillator = context.createOscillator();
  const gain = context.createGain();
  oscillator.type = 'sine';
  oscillator.frequency.setValueAtTime(880, start);
  oscillator.frequency.setValueAtTime(660, start + 0.16);
  gain.gain.setValueAtTime(0.0001, start);
  gain.gain.exponentialRampToValueAtTime(0.12, start + 0.025);
  gain.gain.exponentialRampToValueAtTime(0.0001, start + 0.42);
  oscillator.connect(gain);
  gain.connect(context.destination);
  oscillator.start(start);
  oscillator.stop(start + 0.44);
}

export default function MissionAlertCenter() {
  const [heartbeats, setHeartbeats] = useState<MissionOrmHeartbeat[]>([]);
  const [audioUnlocked, setAudioUnlocked] = useState(false);
  const [notificationPermission, setNotificationPermission] = useState<NotificationPermission>(
    typeof Notification === 'undefined' ? 'denied' : Notification.permission,
  );
  const [pushStatus, setPushStatus] = useState('Not registered');
  const [error, setError] = useState<string | null>(null);
  const audioContextRef = useRef<AudioContext | null>(null);
  const spokenIdsRef = useRef<Set<string>>(new Set());
  const loggedIdsRef = useRef<Set<string>>(new Set());
  const serviceWorkerRef = useRef<ServiceWorkerRegistration | null>(null);

  const refresh = async () => {
    try {
      const rows = await occApi.getOrmMissionHeartbeats();
      setHeartbeats(rows || []);
      setError(null);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Mission heartbeat status unavailable.');
    }
  };

  useEffect(() => {
    void refresh();
    const interval = window.setInterval(() => void refresh(), 15000);
    return () => window.clearInterval(interval);
  }, []);

  const pendingAlerts = useMemo(() => heartbeats.filter(
    (row) => Boolean(row.pending_heartbeat_id && row.pending_timeout_at),
  ), [heartbeats]);
  const pendingSignature = pendingAlerts.map((row) => row.pending_heartbeat_id).join('|');

  useEffect(() => {
    if (!audioUnlocked || pendingAlerts.length === 0) {
      window.speechSynthesis?.cancel();
      return;
    }
    const context = audioContextRef.current;
    if (!context) return;

    for (const alert of pendingAlerts) {
      const heartbeatId = alert.pending_heartbeat_id!;
      if (spokenIdsRef.current.has(heartbeatId)) continue;
      spokenIdsRef.current.add(heartbeatId);

      const minutesRemaining = Math.max(0, Math.ceil((Date.parse(alert.pending_timeout_at!) - Date.now()) / 60000));
      const route = `${alert.departure_airport || 'unknown'} to ${alert.arrival_airport || 'unknown'}`;
      const message = `15D Wings mission alert. Mission ${alert.mission_id}. Route ${route}. ${minutesRemaining} minutes remaining.`;
      if ('speechSynthesis' in window) {
        const utterance = new SpeechSynthesisUtterance(message);
        utterance.rate = 0.96;
        utterance.pitch = 1;
        utterance.volume = 0.9;
        window.speechSynthesis.speak(utterance);
      }

      if (!loggedIdsRef.current.has(heartbeatId)) {
        loggedIdsRef.current.add(heartbeatId);
        void Promise.all([
          occApi.recordOrmHeartbeatEvent(heartbeatId, 'AUDIO_FIRED', `OMAEP-AUDIO:${heartbeatId}`, {
            channel: 'WEB_AUDIO', mission_id: alert.mission_id, tail_number: alert.tail_number,
          }),
          occApi.recordOrmHeartbeatEvent(heartbeatId, 'SPEECH_FIRED', `OMAEP-SPEECH:${heartbeatId}`, {
            channel: 'SPEECH_SYNTHESIS', mission_id: alert.mission_id, route, minutes_remaining: minutesRemaining,
          }),
        ]).catch(() => undefined);
      }

      if (notificationPermission === 'granted' && serviceWorkerRef.current) {
        void serviceWorkerRef.current.showNotification('15D Wings™ Mission Alert', {
          body: `Mission ${alert.mission_id} · ${alert.tail_number} · ${minutesRemaining} minutes remaining. Confirm aircraft availability.`,
          tag: heartbeatId,
          requireInteraction: true,
          data: { url: `/?mission_id=${encodeURIComponent(alert.mission_id)}&heartbeat_id=${encodeURIComponent(heartbeatId)}` },
        });
      }
    }

    playMissionChime(context);
    const interval = window.setInterval(() => playMissionChime(context), 4200);
    return () => window.clearInterval(interval);
  }, [audioUnlocked, pendingSignature, notificationPermission]);

  useEffect(() => {
    const handleServiceWorkerMessage = (event: MessageEvent) => {
      if (event.data?.type !== 'OMAEP_PUSH_RECEIVED') return;
      const heartbeatId = String(event.data?.payload?.heartbeat_id || '');
      if (!heartbeatId) return;
      void occApi.recordOrmHeartbeatEvent(
        heartbeatId,
        'PUSH_RECEIVED',
        `OMAEP-PUSH-RECEIVED:${heartbeatId}`,
        { channel: 'WEB_PUSH' },
      ).catch(() => undefined);
    };
    navigator.serviceWorker?.addEventListener('message', handleServiceWorkerMessage);
    return () => navigator.serviceWorker?.removeEventListener('message', handleServiceWorkerMessage);
  }, []);

  const activate = async () => {
    setError(null);
    try {
      const AudioContextCtor = window.AudioContext || (window as any).webkitAudioContext;
      if (!AudioContextCtor) throw new Error('Web Audio is not supported in this browser.');
      const context = audioContextRef.current || new AudioContextCtor();
      audioContextRef.current = context;
      await context.resume();
      playMissionChime(context);
      setAudioUnlocked(true);

      if ('serviceWorker' in navigator) {
        serviceWorkerRef.current = await navigator.serviceWorker.register('/sw.js');
      }
      if ('Notification' in window) {
        const permission = Notification.permission === 'default'
          ? await Notification.requestPermission()
          : Notification.permission;
        setNotificationPermission(permission);
        if (permission !== 'granted') {
          setPushStatus('Browser notification permission not granted');
        } else {
          try {
            const keyResponse = await fetch('/api/omaep/vapid-public-key', { cache: 'no-store' });
            const keyResult = await keyResponse.json().catch(() => ({}));
            const vapidPublicKey = String(keyResult?.public_key || '').trim();
            if (!keyResponse.ok || !vapidPublicKey) {
              setPushStatus(keyResult?.error?.message || 'VAPID public key not configured; email remains the closed-tab fallback');
            } else {
              const registration = serviceWorkerRef.current || await navigator.serviceWorker.ready;
              let subscription = await registration.pushManager.getSubscription();
              if (!subscription) {
                subscription = await registration.pushManager.subscribe({
                  userVisibleOnly: true,
                  applicationServerKey: decodeVapidKey(vapidPublicKey),
                });
              }
              const json = subscription.toJSON();
              if (!json.keys?.p256dh || !json.keys?.auth) throw new Error('Web Push encryption keys were not returned.');
              await occApi.registerOrmPushSubscription({
                endpoint: subscription.endpoint,
                p256dh: json.keys.p256dh,
                auth: json.keys.auth,
                user_agent: navigator.userAgent,
              });
              setPushStatus('Web Push subscription registered');
            }
          } catch (pushError) {
            setPushStatus(pushError instanceof Error ? pushError.message : 'Web Push registration failed');
          }
        }
      }

      const first = pendingAlerts[0];
      if (first?.pending_heartbeat_id) {
        await occApi.recordOrmHeartbeatEvent(
          first.pending_heartbeat_id,
          'AUDIO_UNLOCKED',
          `OMAEP-AUDIO-UNLOCKED:${first.pending_heartbeat_id}`,
          { channel: 'WEB_AUDIO' },
        ).catch(() => undefined);
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Mission alert sound could not be activated.');
    }
  };

  return (
    <section className="px-4 sm:px-6 pt-3 max-w-6xl w-full mx-auto">
      {!audioUnlocked && (
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 rounded-xl border border-amber-400/30 bg-amber-950/20 px-4 py-3">
          <div className="flex items-center gap-3">
            <VolumeX className="w-5 h-5 text-amber-300 shrink-0" />
            <div>
              <div className="text-xs font-semibold text-amber-100">Mission alert sound is locked for this session</div>
              <div className="text-[11px] text-slate-400">Activate audio and browser notifications before accepting an active ORM position.</div>
            </div>
          </div>
          <button type="button" onClick={activate} className="inline-flex items-center justify-center gap-2 rounded-lg bg-[#1877F2] text-white px-4 py-2 text-xs font-semibold hover:bg-blue-600">
            <Volume2 className="w-4 h-4" /> Activate Alert Sound
          </button>
        </div>
      )}

      {error && (
        <div className="mt-2 flex items-center gap-2 rounded-lg border border-red-500/30 bg-red-950/20 px-3 py-2 text-xs text-red-300">
          <AlertTriangle className="w-4 h-4 shrink-0" /> {error}
        </div>
      )}

      {pendingAlerts.length > 0 && (
        <div className="mt-2 space-y-2" aria-live="assertive">
          {pendingAlerts.map((alert) => {
            const minutes = Math.max(0, Math.ceil((Date.parse(alert.pending_timeout_at!) - Date.now()) / 60000));
            return (
              <div key={alert.pending_heartbeat_id} className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 rounded-xl border border-red-500/50 bg-red-950/35 px-4 py-3 shadow-lg shadow-red-950/20">
                <div className="flex items-center gap-3">
                  <BellRing className="w-5 h-5 text-red-300 shrink-0 animate-pulse" />
                  <div>
                    <div className="text-xs font-bold text-red-200">ACTION REQUIRED · MISSION {alert.mission_id}</div>
                    <div className="text-[11px] text-slate-300">Tail {alert.tail_number} · {alert.departure_airport || '—'} → {alert.arrival_airport || '—'} · {minutes} minutes remaining</div>
                  </div>
                </div>
                <button type="button" onClick={() => window.location.hash = `heartbeat-indicator-${alert.mission_id}-${alert.tail_number}`} className="text-xs font-semibold text-white underline underline-offset-4">
                  Open mission response
                </button>
              </div>
            );
          })}
        </div>
      )}

      {audioUnlocked && (
        <div className="mt-1 text-[10px] text-slate-500">
          Audio active this session · Browser notifications: {notificationPermission} · Push: {pushStatus}
        </div>
      )}
    </section>
  );
}
