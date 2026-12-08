import React, { useEffect, useRef, useState } from 'react';
import { Loader2, MapPin, Search } from 'lucide-react';
import { occApi } from '../lib/api';
import type { AirportLookupItem } from '../types/occ';

interface AirportSearchInputProps {
  label?: string;
  placeholder?: string;
  disabled?: boolean;
  initialQuery?: string;
  clearOnSelect?: boolean;
  excludeIcaoCodes?: string[];
  helperText?: string;
  onSelect: (airport: AirportLookupItem) => void;
}

export const AirportSearchInput: React.FC<AirportSearchInputProps> = ({
  label,
  placeholder = 'Search by ICAO, IATA, airport name, or city...',
  disabled = false,
  initialQuery = '',
  clearOnSelect = false,
  excludeIcaoCodes = [],
  helperText,
  onSelect,
}) => {
  const [query, setQuery] = useState(initialQuery);
  const [results, setResults] = useState<AirportLookupItem[]>([]);
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [hasSearched, setHasSearched] = useState(false);

  const containerRef = useRef<HTMLDivElement | null>(null);
  const seqRef = useRef(0);

  useEffect(() => {
    setQuery(initialQuery);
  }, [initialQuery]);

  useEffect(() => {
    const handleOutside = (event: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    document.addEventListener('mousedown', handleOutside);
    return () => document.removeEventListener('mousedown', handleOutside);
  }, []);

  useEffect(() => {
    if (disabled) return;
    const trimmed = query.trim();
    if (trimmed.length < 2) {
      setResults([]);
      setLoading(false);
      setErrorMsg(null);
      setHasSearched(false);
      return;
    }

    const requestSeq = ++seqRef.current;
    const timer = window.setTimeout(async () => {
      setLoading(true);
      setErrorMsg(null);
      try {
        const res = await occApi.searchAirports(trimmed);
        if (seqRef.current !== requestSeq) return;
        setResults(res.items || []);
        setHasSearched(true);
        setOpen(true);
      } catch (err) {
        if (seqRef.current !== requestSeq) return;
        setResults([]);
        setHasSearched(true);
        setErrorMsg(err instanceof Error ? err.message : 'Unable to search airfields.');
        setOpen(true);
      } finally {
        if (seqRef.current === requestSeq) {
          setLoading(false);
        }
      }
    }, 220);

    return () => window.clearTimeout(timer);
  }, [query, disabled]);

  const excludedSet = new Set(excludeIcaoCodes.map((c) => c.trim().toUpperCase()));

  const handleChoose = (airport: AirportLookupItem) => {
    onSelect(airport);
    setOpen(false);
    setErrorMsg(null);
    if (clearOnSelect) {
      setQuery('');
      setResults([]);
      setHasSearched(false);
    } else {
      setQuery(`${airport.icao_code} — ${airport.name}`);
    }
  };

  return (
    <div ref={containerRef} className="relative space-y-1">
      {label && <label className="block text-[11px] text-[#9E9CB5]">{label}</label>}
      <div className="relative">
        <Search className="w-3.5 h-3.5 text-[#9E9CB5] absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
        <input
          type="text"
          value={query}
          disabled={disabled}
          onFocus={() => {
            if (results.length > 0 || errorMsg || (hasSearched && query.trim().length >= 2)) {
              setOpen(true);
            }
          }}
          onChange={(e) => {
            setQuery(e.target.value);
            if (e.target.value.trim().length >= 2) {
              setOpen(true);
            } else {
              setOpen(false);
            }
          }}
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              setOpen(false);
            }
          }}
          placeholder={placeholder}
          className="w-full bg-[#09090D] border border-white/15 rounded-xl pl-8 pr-8 py-2 text-xs text-white placeholder:text-[#6E6C84] focus:outline-none focus:border-sky-400/60 disabled:opacity-50"
        />
        {loading && (
          <Loader2 className="w-3.5 h-3.5 text-sky-300 animate-spin absolute right-3 top-1/2 -translate-y-1/2 pointer-events-none" />
        )}
      </div>

      {helperText && <p className="text-[11px] text-[#9E9CB5]">{helperText}</p>}

      {open && query.trim().length >= 2 && (
        <div
          role="listbox"
          className="absolute left-0 right-0 mt-1 rounded-xl bg-[#0E1018] border border-white/15 shadow-2xl z-50 max-h-64 overflow-y-auto divide-y divide-white/5"
        >
          {errorMsg ? (
            <div className="px-3.5 py-2.5 text-xs text-rose-300">{errorMsg}</div>
          ) : loading && results.length === 0 ? (
            <div className="px-3.5 py-2.5 text-xs text-[#9E9CB5]">Searching airfields...</div>
          ) : results.length === 0 && hasSearched ? (
            <div className="px-3.5 py-2.5 text-xs text-[#9E9CB5]">
              No matching airfields found for &ldquo;{query.trim()}&rdquo;.
            </div>
          ) : (
            results.map((airport) => {
              const alreadyAdded = excludedSet.has(airport.icao_code.toUpperCase());
              const metaParts = [
                airport.iata_code ? `IATA ${airport.iata_code}` : null,
                airport.city,
                airport.country,
                airport.type ? airport.type.replace(/_/g, ' ') : null,
              ].filter(Boolean);

              return (
                <button
                  key={`${airport.icao_code}-${airport.code}-${airport.name}`}
                  type="button"
                  disabled={alreadyAdded}
                  onClick={() => handleChoose(airport)}
                  className="w-full text-left px-3.5 py-2.5 hover:bg-white/5 transition-colors flex items-start justify-between gap-3 disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  <div className="min-w-0 space-y-0.5">
                    <div className="flex flex-wrap items-center gap-2 text-xs">
                      <span className="font-display-syncopate text-sky-300 shrink-0">
                        {airport.icao_code}
                      </span>
                      <span className="text-slate-500">—</span>
                      <span className="text-white font-medium truncate">{airport.name}</span>
                    </div>
                    {metaParts.length > 0 && (
                      <div className="text-[11px] text-[#9E9CB5] font-mono-tabular truncate">
                        {metaParts.join(' · ')}
                      </div>
                    )}
                  </div>
                  <div className="shrink-0 flex items-center gap-1.5 pt-0.5">
                    {alreadyAdded ? (
                      <span className="text-[11px] text-emerald-300">Added</span>
                    ) : (
                      <MapPin className="w-3.5 h-3.5 text-[#9E9CB5]" />
                    )}
                  </div>
                </button>
              );
            })
          )}
        </div>
      )}
    </div>
  );
};
