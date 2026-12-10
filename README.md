# Station Reach

How well does a station connect? Pick a home station and see where its trains go, how often, and every journey
across a day to and from a place you care about.

Live at https://commute.tobermory.io

- **Direct services**: a map of every station reached without changing (line thickness is how many trains run each
  stretch), departures per hour, and a table of destinations with frequency and fastest time.
- **Getting to…**: every journey to a destination (a station, street or place) and back, on a day timeline, with
  journeys a day, frequency, fastest and typical time, first and last train, and the longest daytime gap. Hover a
  journey for its legs, operators and connections.
- **Journey settings**: modes of transport, walking speed and a minimum time to change (default 5 minutes, National
  Rail's standard; the router's own station minimum is about 2 minutes everywhere).

## Train trivia

`/trivia` ranks stations by things the national timetable can tell us: direct destinations, trains a day, reach with
one change, how many changes it takes to get anywhere, first and last trains and more, for a typical weekday, Saturday
and Sunday, plus a "changes between two stations" finder. It is also a static page, reading `public/trivia/network.json`.

To rebuild that file:

1. Subscribe (free) to **NWR Schedule** on [raildata.org.uk](https://raildata.org.uk). The marketplace can't send files
   to a program on request, so download the latest `CIF_ALL_FULL_DAILY_toc-full.json.gz` (about 165 MB) by hand from the
   product's **Data files** tab and put it in `data/` (git-ignored).
2. `node scripts/build-trivia.mjs` (about 10 seconds).

The reference days are set at the top of the script, or with `WEEKDAY=`, `SATURDAY=`, `SUNDAY=` (YYYY-MM-DD). Check them
before trusting the output: January 2027, for example, has the North Wales coast and the Huddersfield line replaced by
buses, which makes them look trainless, so the default is mid-April 2027. The script prints how many listed stations have
no train (mostly Underground and DLR, which aren't in the national timetable).

The passenger rankings only count trains with public stops (no freight, empty stock or buses). The highest-priority schedule record wins on the
day (cancellation, then overlay, then new, then permanent). A change is a change of train at the same station, with no
walking links and no allowance for connection times. `public/stations.json` is the station list (also used for the home station search) (code, name, latitude,
longitude); stations with several timetable locations are matched through their shared STANOX plus a few aliases.
The **Freight and other trains** tab (`public/trivia/freight.json`, written by the same script) covers the trains with no
public stops, grouped by category code and headcode into freight, empty stock, light locomotives, engineering and
specials. Each type is a clickable tile, and a station row opens to show its trains (read from `public/trivia/freight-detail.json`, loaded only when a row is opened). It shows which stations they pass through or stop at, the busiest terminals and yards (named from the
timetable's own location names), and the longest workings. Mileage follows the route through listed stations, so it's a
guide. One-off specials, charters and Royal Trains are scheduled too close to the day to appear in a timetable this far
ahead, and Parliamentary trains can't be told apart from ordinary ones.

The timetable is Network Rail's, licensed under the Open Government Licence v3.0, and the page carries the attribution.

Scheduled timetables and routing come from [Transitous](https://transitous.org) (MOTIS, built on operators'
published data), so engineering works and strikes may not show. The map uses OpenStreetMap tiles. There is no
backend and no API key: it is one static page.

## Run locally

```
npm start
```

Then open http://localhost:4400.

## Deploy

```
npm run deploy
```

Deploys `public/` as a Cloudflare Worker with static assets, on the custom domain `commute.tobermory.io`.

## Licence and data

The code is MIT licensed (see `LICENSE`). Timetable data and routing come from Transitous, whose
[usage policy](https://transitous.org/api/) asks for open-source, non-commercial, light use; the page credits its
[data sources](https://transitous.org/sources/) and gives a contact address. Map tiles follow the
[OpenStreetMap tile usage policy](https://operations.osmfoundation.org/policies/tiles/).
