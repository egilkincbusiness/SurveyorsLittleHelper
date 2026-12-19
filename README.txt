Surveyor's Little Helper - SLH-v0.26
Put every file in this folder at the top level of your GitHub repository (keep the data and icons folders).
data/townships.json and data/ngs.json are included. ngs.json has Knox County marks only so far.
To add Cedar: download Cedar from the NGS datasheets page, then run  python convert_ngs.py knox.zip cedar.zip  and replace data/ngs.json.
Surveyor names: edit data/surveyors.json, one line per license like  "657": "Lastname"
Test without GPS: add ?lat=42.5985&lon=-97.6451 to the web address (optionally &r=1.5 for miles).

New in v0.7: config.js holds the CARTO key (paste it between the quotes). version.json drives the 'new version available' notice:
when you publish a new version, version.json and the VERSION line in app.js must match.
data/counties.json (county outlines) and the full data/surveyors.json (names) are included.

New in v0.8: every section of each loaded county the search circle touches is drawn; county and state name tags beside borders.
Counties in data/counties.json are the loaded ones (sections outside them show nothing). To add a county later, add its outline to
counties.json and its sections and surveys to the data files.
Optional data/states.json (from collect_states.py) adds the neighboring state's line and name tag (South Dakota).

New in v0.9: data/places.json (21 incorporated towns, from collect_places.py) drives town shading, outlines and names on all map styles.
data/ngs.json now holds Knox and Cedar marks (226). The zoom-out cap is ZOOM.min near the top of app.js.

New in v0.10: data/cities.json holds 495 surveys filed by town and subdivision (from collect_cities.py; no section recorded).
They show in the list for the town you are standing in; Settings > "Include town surveys" adds every town within the search distance.
List filters are now one compact block: Surveyor, Subdivision (only when town surveys are in range) and a two-handle Years slider (tap a year to type it).
County and state name tags are drawn over the survey-count circles and under town names.

New in v0.11: the year boxes are now pick-lists (no keyboard pops up), which should stop the bottom Map/List bar from disappearing; short screens hide the distance slider.

New in v0.12: Surveyor and Subdivision filters are multi-select panels (tick several, search, Select shown, then Apply).

New in v0.13: orange "Filters on" pill on the map (tap to clear); subdivision picks clear themselves when none are in range; zero-result list names the active filters with a Clear button.

New in v0.14: roads (data/roads.json from collect_roads.py): highways with number shields, county roads and town streets that appear as you zoom in, bigger road names; Roads toggle in Layers; the Map style switches to CARTO no-labels tiles so only our names show.

New in v0.15: roads show as an orange edge on each side of the section line (section line stays on top); road names stay put on the road while zooming instead of hopping.

New in v0.16: GLO plats, BLM plats and SSO plats (data/plats.json), three toggles under Show on map (on by default), plats count in the section circles and are listed under surveys. Year slider and surveyor/subdivision filters: the slider leaves plats alone, a surveyor or subdivision filter hides them. NGS stays off by default.

New in v0.17: in a town the header reads County · S-T-R then the town name; count circle steps 14 px diagonally (inside its own section) off the crosshair; NGS "Recovered since" slider on the Layers panel; NGS info box has Close, Datasheet and Navigate stacked on the right; tapping a mark no longer flashes shut after a slight finger drift.

New in v0.18: "Go to a section…" in the menu (Section, Township, Range pick-lists; keeps your slider radius and zoom); all Show on map tick boxes moved from Layers to the menu (Layers keeps Map style only); BLM corners row removed; count circle steps away from the crosshair (north-east or south-west); section numbers stay visible down to about 16 px per mile, even under the crosshair.

New in v0.19: menu reorganized (Search Settings with a GPS / Map Center / Tapped Location selector and inline Go to a Section; Show On Map; Include In Surveys with BLM plats; About & Disclaimer opens over the menu so Close/Back returns to it). GPS option is greyed when location permission is off and shows how to turn it on.

New in v0.20: "Include Towns within Search Radius" (renamed town surveys toggle, off by default) and new "Include Section while inside a Town" (off by default): inside a town with it off, the list shows that town's surveys only (no section surveys, no plats), the section circles and section highlight are hidden and the town is highlighted instead.

New in v0.21: data is split into one file per county (data/county/knox.json, cedar.json) plus data/index.json; the app downloads only the
counties a search reaches and shows "Loading ... County" while it does. The combined collector files (sections_all, surveys_all,
roads, plats) are no longer part of the app. To rebuild the county files after a new collection, run
  python split_counties.py SOURCE_FOLDER data
(SOURCE_FOLDER holds sections_all.json surveys_all.json roads.json plats.json counties.json cities.json).
A survey that touches two counties is stored in both files; the app keeps one copy.
The disclaimer is shown on first use, then again once a year, and again whenever DISC_VERSION in app.js is raised.
To change the version number everywhere in one step:  python set_version.py 0.22 .   (run it inside the app folder; with no number it only checks)

New in v0.25: "SSO PLSS Corners" layer (Menu > Show On Map, off by default): yellow squares with a white border, same size as the NGS triangles, from the State Surveyor's Office corner database (data/corners.json, statewide, 23,479 points, loaded only when the layer is switched on). Tap a square for its corner, section, submitter and year. Rebuild with tools/build_corners.py. In GPS mode, as you move the map re-centers on you but keeps the zoom you chose.

New in v0.26: survey data refreshed 2026-12-18 with refresh.py (Cedar and Knox: 2,794 surveys, 13 new since Nov 25; 499 town surveys). Disclaimer: added a corners bullet and "as is / no warranties / no liability / at your own risk" wording (DISC_VERSION 3, so everyone sees it once more).
