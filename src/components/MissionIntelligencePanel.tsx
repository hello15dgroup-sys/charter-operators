import React, { useCallback, useEffect, useState } from 'react';
import { AlertTriangle, CheckCircle2, CloudSun, Loader2, RefreshCw, ShieldCheck, Thermometer, ThermometerSnowflake, ThermometerSun } from 'lucide-react';
import { LiquidGlassButton } from './LiquidGlassButton';
import { NeoInset } from './NeumorphicPrimitives';
import { occApi } from '../lib/api';
import type { MissionIntelligenceAssessment, MissionIntelligenceHistory } from '../types/occ';

interface MissionIntelligencePanelProps {
  missionReference: string;
  aircraftId: string;
}

const statusLabel: Record<string, string> = {
  INFORMATION: 'No additional attention findings',
  ATTENTION: 'Items need attention',
  CRITICAL_REVIEW: 'Priority technical review',
  DATA_INCOMPLETE: 'Assessment data incomplete',
};

function temperatureLabel(value: unknown): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 'Temperature unavailable';
  if (value <= 0) return 'Freezing';
  if (value <= 10) return 'Cold';
  if (value <= 18) return 'Cool';
  if (value <= 26) return 'Mild';
  if (value <= 32) return 'Warm';
  return 'Hot';
}

export const MissionIntelligencePanel: React.FC<MissionIntelligencePanelProps> = ({
  missionReference,
  aircraftId,
}) => {
  const [assessment, setAssessment] = useState<MissionIntelligenceAssessment | null>(null);
  const [history, setHistory] = useState<MissionIntelligenceHistory | null>(null);
  const [running, setRunning] = useState(false);
  const [loadingHistory, setLoadingHistory] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const refreshHistory = useCallback(async () => {
    setLoadingHistory(true);
    try {
      const result = await occApi.getMissionIntelligenceHistory(missionReference, 20);
      setHistory(result);
      const latest = result.assessments?.[0] as unknown as MissionIntelligenceAssessment | undefined;
      if (latest) setAssessment(latest);
    } catch {
      // A history read failure must not prevent a fresh assessment.
    } finally {
      setLoadingHistory(false);
    }
  }, [missionReference]);

  useEffect(() => {
    let active = true;
    const loadAndRefreshIfNeeded = async () => {
      setLoadingHistory(true);
      try {
        const result = await occApi.getMissionIntelligenceHistory(missionReference, 20);
        if (!active) return;
        setHistory(result);
        const latest = result.assessments?.[0] as unknown as MissionIntelligenceAssessment | undefined;
        if (latest) setAssessment(latest);

        const latestRow = result.assessments?.[0] as Record<string, unknown> | undefined;
        const latestAircraftId = String(latestRow?.aircraft_id || (latestRow?.aircraft as any)?.id || '');
        const assessedAt = Date.parse(String(latestRow?.assessed_at || ''));
        const stale = !latest || latestAircraftId !== aircraftId ||
          !Number.isFinite(assessedAt) || Date.now() - assessedAt > 30 * 60 * 1000;

        // On opening a mission, refresh missing, aircraft-mismatched or older-than-30-minute screening.
        if (active && aircraftId && stale) {
          setRunning(true);
          try {
            const fresh = await occApi.runMissionIntelligenceAssessment(missionReference, aircraftId);
            if (active) setAssessment(fresh);
            const refreshed = await occApi.getMissionIntelligenceHistory(missionReference, 20);
            if (active) setHistory(refreshed);
          } catch (err) {
            if (active) setError(err instanceof Error ? err.message : 'Mission Intelligence could not refresh this assessment.');
          } finally {
            if (active) setRunning(false);
          }
        }
      } catch {
        // A history read failure must not prevent an operator from starting a fresh assessment manually.
      } finally {
        if (active) setLoadingHistory(false);
      }
    };
    void loadAndRefreshIfNeeded();
    return () => { active = false; };
  }, [missionReference, aircraftId]);

  const runAssessment = async () => {
    if (!aircraftId || running) return;
    setRunning(true);
    setError(null);
    try {
      const result = await occApi.runMissionIntelligenceAssessment(missionReference, aircraftId);
      setAssessment(result);
      await refreshHistory();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Mission Intelligence could not complete this assessment.');
    } finally {
      setRunning(false);
    }
  };

  const routeSnapshot = assessment?.route as {
    departure?: { code?: string };
    destination?: { code?: string };
  } | undefined;
  const weatherStatus = String((assessment?.weather as Record<string, unknown> | undefined)?.provider_status || 'NOT_ASSESSED');
  const weatherSnapshot = assessment?.weather as Record<string, any> | undefined;
  const routeWeatherPoints = Array.isArray(weatherSnapshot?.route_points) ? weatherSnapshot.route_points : [];

  const assessmentTone = assessment?.assessment_status === 'CRITICAL_REVIEW'
    ? 'text-rose-300 border-rose-400/25'
    : assessment?.assessment_status === 'ATTENTION' || assessment?.assessment_status === 'DATA_INCOMPLETE'
      ? 'text-amber-300 border-amber-400/25'
      : 'text-sky-300 border-sky-400/25';

  return (
    <NeoInset className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <ShieldCheck className="w-4 h-4 text-sky-300" />
          <div>
            <div className="text-xs font-medium text-white">Mission Intelligence</div>
            <div className="text-[11px] text-[#9E9CB5]">Maintenance, MEL and route-weather screening</div>
          </div>
        </div>
        <LiquidGlassButton mode="blue" size="xs" disabled={!aircraftId || running} onClick={runAssessment}>
          {running ? <><Loader2 className="w-3.5 h-3.5 animate-spin" /><span>Checking mission...</span></> : <><RefreshCw className="w-3.5 h-3.5" /><span>Run assessment</span></>}
        </LiquidGlassButton>
      </div>

      {!aircraftId && (
        <p className="text-[11px] text-[#B4B2C8]">Select an aircraft to assess its maintenance evidence against this mission and route.</p>
      )}

      {error && <p role="alert" className="text-xs text-rose-300">{error}</p>}

      {assessment && (
        <div className={`rounded-xl border bg-black/25 p-3 space-y-2 ${assessmentTone}`}>
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-medium">{statusLabel[assessment.assessment_status] || assessment.assessment_status}</span>
            <span className="text-[10px] text-[#9E9CB5]">{new Date(assessment.assessed_at).toLocaleString()}</span>
          </div>
          <div className="text-[11px] text-[#B4B2C8]">
            Aircraft {assessment.aircraft?.registration || '—'} · {routeSnapshot?.departure?.code || '—'} → {routeSnapshot?.destination?.code || '—'}
          </div>
          <div className="text-[10px] text-[#9E9CB5]">
            Weather data: {weatherStatus.replaceAll('_', ' ')} · {assessment.findings?.length || 0} finding(s)
          </div>
          <div className="text-[10px] text-[#9E9CB5]">
            Weather data by <a href="https://aviationweather.gov/data/api/" target="_blank" rel="noreferrer" className="text-sky-300 underline">AviationWeather.gov</a> (METAR/TAF) · <a href="https://developers.google.com/maps/documentation/weather/overview" target="_blank" rel="noreferrer" className="text-sky-300 underline">Google Weather</a> (general forecast)
          </div>
          {routeWeatherPoints.length > 0 && (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              {routeWeatherPoints.map((point: any, index: number) => {
                const forecast = point?.forecast;
                const current = forecast?.current;
                const summary = forecast?.summary;
                const low = typeof summary?.minimum_temperature_c === 'number' ? summary.minimum_temperature_c : null;
                const high = typeof summary?.maximum_temperature_c === 'number' ? summary.maximum_temperature_c : null;
                const condition = summary?.condition || current?.condition || 'Conditions unavailable';
                const thermalValue = low ?? (typeof current?.temperature_c === 'number' ? current.temperature_c : null);
                return (
                  <div key={`${point?.label || 'point'}-${index}`} className="rounded-lg border border-white/10 bg-black/20 p-2.5 space-y-1.5">
                    <div className="text-[10px] uppercase tracking-wider text-[#9E9CB5]">{String(point?.label || 'ROUTE POINT').replaceAll('_', ' ')}</div>
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-1.5 text-xs text-white">
                        {thermalValue !== null && thermalValue <= 10
                          ? <ThermometerSnowflake className="w-4 h-4 text-sky-300" />
                          : thermalValue !== null && thermalValue >= 26
                            ? <ThermometerSun className="w-4 h-4 text-amber-300" />
                            : <Thermometer className="w-4 h-4 text-slate-300" />}
                        <span className="font-mono font-semibold">
                          {low !== null && high !== null ? `${low.toFixed(0)}°–${high.toFixed(0)}°C`
                            : typeof current?.temperature_c === 'number' ? `${current.temperature_c.toFixed(0)}°C` : '—'}
                        </span>
                      </div>
                      <span className={`text-[10px] ${thermalValue !== null && thermalValue <= 10 ? 'text-sky-300' : thermalValue !== null && thermalValue >= 26 ? 'text-amber-300' : 'text-[#9E9CB5]'}`}>
                        {temperatureLabel(thermalValue)}
                      </span>
                    </div>
                    <div className="flex items-center gap-1.5 text-[11px] text-[#CBD5E1]">
                      <CloudSun className="w-3.5 h-3.5 text-amber-300" />
                      {condition}
                    </div>
                    {typeof summary?.feels_like_minimum_c === 'number' && typeof summary?.feels_like_maximum_c === 'number' && (
                      <div className="text-[10px] text-[#9E9CB5]">Feels like {summary.feels_like_minimum_c.toFixed(0)}°–{summary.feels_like_maximum_c.toFixed(0)}°C</div>
                    )}
                    {typeof summary?.maximum_wind_speed_kmh === 'number' && (
                      <div className="text-[10px] text-[#9E9CB5]">Max wind {summary.maximum_wind_speed_kmh.toFixed(0)} km/h</div>
                    )}
                    {typeof summary?.maximum_thunderstorm_probability_pct === 'number' && (
                      <div className="text-[10px] text-[#9E9CB5]">Thunderstorm probability {summary.maximum_thunderstorm_probability_pct}%</div>
                    )}
                    <div className="text-[9px] text-[#64748B]">Mission-day forecast · {summary?.target_date || forecast?.target_date || 'date unavailable'}</div>
                  </div>
                );
              })}
            </div>
          )}
          {assessment.findings?.length ? (
            <div className="space-y-2">
              {assessment.findings.map((finding) => (
                <div key={finding.code} className="rounded-lg bg-black/25 p-2.5 space-y-1">
                  <div className="flex items-center gap-2 text-xs text-white">
                    {finding.severity === 'CRITICAL_REVIEW'
                      ? <AlertTriangle className="w-3.5 h-3.5 text-rose-300" />
                      : finding.severity === 'ATTENTION'
                        ? <AlertTriangle className="w-3.5 h-3.5 text-amber-300" />
                        : <CheckCircle2 className="w-3.5 h-3.5 text-sky-300" />}
                    <span>{finding.title}</span>
                  </div>
                  <p className="text-[11px] leading-relaxed text-[#CBD5E1]">{finding.message}</p>
                  {finding.action_required && <p className="text-[11px] text-sky-200">Next step: {finding.action_required}</p>}
                </div>
              ))}
            </div>
          ) : (
            <p className="text-xs text-[#CBD5E1]">No additional screening findings were generated from the evidence available to this assessment.</p>
          )}
          <p className="text-[10px] text-[#9E9CB5]">{assessment.note}</p>
        </div>
      )}

      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 text-[10px] uppercase tracking-wider text-[#9E9CB5]">
          <CloudSun className="w-3.5 h-3.5" /> Operations log
        </div>
        <button type="button" onClick={() => void refreshHistory()} disabled={loadingHistory} className="text-[10px] text-sky-300 disabled:opacity-50">
          {loadingHistory ? 'Refreshing…' : 'Refresh log'}
        </button>
      </div>
      {history?.operations_log?.length ? (
        <div className="space-y-1.5">
          {history.operations_log.slice(0, 5).map((event) => (
            <div key={event.id} className="flex gap-2 text-[11px]">
              <span className="text-[#64748B] shrink-0">{new Date(event.occurred_at).toLocaleString()}</span>
              <span className={event.severity === 'CRITICAL_REVIEW' ? 'text-rose-300' : event.severity === 'ATTENTION' ? 'text-amber-300' : 'text-[#CBD5E1]'}>{event.message}</span>
            </div>
          ))}
        </div>
      ) : (
        <p className="text-[11px] text-[#9E9CB5]">No Mission Intelligence events have been recorded for this mission yet.</p>
      )}
      <p className="text-[10px] text-[#9E9CB5]">
        Screening support only. This does not certify airworthiness, determine MEL dispatchability or issue a flight release. The operator’s authorised personnel retain the operational decision.
      </p>
    </NeoInset>
  );
};
