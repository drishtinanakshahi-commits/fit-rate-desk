# FIT Rate Desk live rates

This service reads the public Oberoi and Trident booking pages for a selected hotel, guest count, and stay. It returns the official room categories and the room-only / breakfast rate cards it can verify. Rate cards for promotions are not mapped to BAR fields. Sold-out is returned only when the official result names the requested date and says the selected room/rate is not available. Ambiguous empty results stay `not_checked`.

## Run locally

1. Install Docker.
2. From this folder, run `docker build -t fit-rate-desk-live-rates .`.
3. Run `docker run --rm -p 8787:8787 -e PORT=8787 fit-rate-desk-live-rates`.
4. Check `http://localhost:8787/health`.

## Deploy

The repository root has a Render Blueprint in `render.yaml`. Import the repository as a Blueprint in Render and deploy its Docker web service. After deployment, check the service's `/health` endpoint and make sure the URL is `https://fit-rate-desk-live-rates-drishti.onrender.com` (or update `RATE_API_BASE` in the HTML if Render assigns a different address).

The shared HTML requests `/api/stay` on every hotel/date/occupancy change and again before continuing to the rate step. One-night official page requests are made for each night so the rate table can preserve night-by-night changes. The service reads one page at a time, with pictures switched off, because the free server is small; answers are reused for ten minutes unless `fresh=1` is sent. If a booking page does not clearly return rates or a date-specific unavailable message, the app leaves that night unchecked and blocks quote preparation.

The Blueprint uses Render's free plan. Free services sleep after inactivity and can take about a minute to wake, so the first live search after a quiet period may wait. See [Render's free service limits](https://render.com/docs/free).
