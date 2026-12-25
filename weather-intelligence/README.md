# 15D Weather Intelligence

A private Cloudflare Worker consumed through Cloudflare service bindings by 15D Wings applications.

## Providers
1. AviationWeather.gov: METAR and TAF station products.
2. Google Weather API: current conditions and daily forecasts (up to 10 days).
3. Public model datasets: reserved for future supplementary integration.

## Endpoints
- `GET /v1/health`
- `GET /v1/point?lat=<latitude>&lon=<longitude>&icao=<ICAO>`

The worker is intentionally not exposed on workers.dev. Consumers must use a Cloudflare service binding named `WEATHER_INTELLIGENCE` targeting service `15d-weather-intelligence`.

## Secret
Set `GOOGLE_WEATHER_API_KEY` with `wrangler secret put GOOGLE_WEATHER_API_KEY --config wrangler.weather.toml`. Restrict the Google key to the Weather API in Google Cloud.

## Deploy
`npx wrangler deploy --config wrangler.weather.toml`

AviationWeather.gov requires server-side requests, a custom User-Agent, sensible caching and request pacing. This service caches METAR for 2 minutes, TAF for 10 minutes, Google current conditions for 10 minutes and Google hourly forecasts for 30 minutes.

This is weather information and decision support only. It does not replace an operator-approved aviation weather briefing or licensed dispatch decisions.
