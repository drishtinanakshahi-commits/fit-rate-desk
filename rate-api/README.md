# FIT Rate Desk live rates

This service opens the official Oberoi or Trident booking page for a hotel, stay and number of adults, and returns every room and plan that page offers.

- **One page load covers the whole stay.** The booking page runs its own rate search as it opens. The service reads that answer, which has a price for each night, and closes the page.
- **Only the two booking sites can load.** Advertising and tracking scripts and pictures are blocked, which is what makes it fast.
- **Prices are always read for one room.** For two or more rooms the site returns one combined price, so the app multiplies the one-room price instead.
- Answers are reused for ten minutes, unless `fresh=1` is sent.
- A closed or unavailable stay is reported only when the booking page says so. If the page changes format, the service returns an error instead of guessing.

## Logins

Every rate request needs a sign-in. Set `LOGINS` in Render under Environment, one person per line:

    drishti:a-long-passcode
    riya:another-passcode

Names ignore capitals. Passcodes need 8 or more characters and cannot contain a comma. Removing a line, or changing a passcode, signs that person out once the service restarts. Ten wrong tries lock a name for 15 minutes. Never put real logins in this repository. With no logins set, the service gives out no rates.

## Request

`/api/stay?hotel=5272&arrive=2027-02-09&depart=2027-02-11&adults=2&need=2`

`adults` is per room. `need` is the number of rooms wanted, used only to flag plans with too few rooms left. Up to 31 nights.

## GST details

`/api/gst?name=...` lists matching registrations, and `/api/gst?gstin=...` returns one with its address. Both need a sign-in. Lookups go to GSTVerify (gst.getbusiness.co.in). Set its key as `GST_API_KEY` in Render, never in this repository. Without a key the app asks for the details to be typed in.

## Run locally

    docker build -t fit-rate-desk-live-rates .
    docker run --rm -p 8787:8787 -e LOGINS="test:test-passcode" fit-rate-desk-live-rates

## Deploy

`render.yaml` in the repository root describes the Render service. If Render does not deploy new commits by itself, use Manual Deploy, then Deploy latest commit. `/health` shows `"version":4` when this version is running.

Free services sleep after 15 idle minutes and take about a minute to wake.
