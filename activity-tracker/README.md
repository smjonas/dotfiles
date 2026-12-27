# activity: what do I do all day?

Records which app, site, herdr tab and Claude session is in front of me, whether I'm active, and how
long agents wait for me. The goal is to find out what to improve in my agentic workflow.

```
activity day                  today; also: yesterday, 2026-12-28, --json
activity status               is it recording, and what came in last
activity sql "SELECT * FROM v_sites ORDER BY day DESC, active_min DESC LIMIT 20"
activity pause / resume
activity forget "2026-12-28 14:00" "2026-12-28 15:00"
activity board                a day as JSON to draw; `activity board 28`: the last 28 days
```

## Setup

On a new machine, `~/dotfiles/install.sh` does all of this. With the dotfiles already in place:

```
sudo apt install python3-xlib
cd ~/dotfiles && stow -S activity-tracker herdr
systemctl --user daemon-reload
systemctl --user enable --now activity-tracker
```

Once is enough: it starts at every login. `herdr` brings the Activity tab (ctrl-shift-a).

Is it running? The first line of `activity status` says `recording`, `paused` (`activity resume`
continues) or `not running`. Below it, `system / running` and `window / focus` should be seconds old;
`input` only changes when I type, click or scroll. If it isn't running:

```
systemctl --user status activity-tracker
journalctl --user -u activity-tracker -n 20
```

- Needs X11 (not Wayland). The lock screen is only noticed on Cinnamon, URLs only come from Firefox.
- The database isn't in the dotfiles: each machine has its own, and starts with the Claude logs it has.
- After changing the recorder or a source: `systemctl --user restart activity-tracker`.

## Privacy

- Offline: the service can only create unix sockets (`RestrictAddressFamilies` in the unit), which
  also holds for everything it starts. Nothing listens on a port. Commands you run by hand contain no
  network code, but aren't sandboxed.
- Programs in herdr are stored by name, never with their arguments. Keys are counted, never identified. Prompt text isn't stored, only its length.
- Full URLs are stored, except the values of parameters that hold credentials (`redact_params`) and
  `user:password@`. Private windows are stored as "(private window)".
- The database is `~/.local/share/activity-tracker/activity.db`, readable only by me, not encrypted.
  Window and page titles are in it.

## How it works

`recorder.py` samples `sources.py` once a second and writes intervals to `events`. Every two minutes
`activity refresh` imports Claude's transcripts, looks up URLs, and derives `segments` and `waits` for
today, yesterday and every day last derived with other settings. `events` never depends on settings, so the rest can be recomputed.

| To change | Edit |
|---|---|
| categories, idle limits, redaction, Claude folders | `~/.config/activity-tracker/config.json`; all days follow within two minutes |
| a metric | a view in `views.sql` |
| what is recorded | a class in `sources.py` |
| how presence or waiting is decided | `timeline.py` |

Tests: `python3 -m pytest .local/lib/activity-tracker/tests`

## Data, for a dashboard

The herdr mod `activity` (`~/dotfiles/herdr/.config/herdr-app/mods/activity`, ctrl-shift-a) draws
`activity board`. `colored` in the config says which categories get a color of their own, in the
order of the mod's palette; the rest are gray.

For another one: read `activity day --json`, or open the database read-only. Times are milliseconds since the epoch.

- **`segments`**: the timeline, no overlaps. `presence`, `app`, `title`, `url`, `host`, `category`, herdr
  `space`/`tab`/`terminal`/`program`, `agent_state`, Claude `session`/`origin`/`repo`, and input counts.
- **`waits`**: an agent `finished` or was `blocked` at `since`, I first looked at `seen`, and `answered`.
  `here_ms`, `elsewhere_ms`, `away_ms` and `elsewhere_top` say where the time went. They are empty
  when `tracked` is 0 (the recorder wasn't running).
- **Views**: `v_days`, `v_categories`, `v_sites`, `v_programs`, `v_sessions`, `v_claude`.
- **`sessions`**: title, repo, branch and origin (`host` or `container`) per Claude session.
- **`events`**: raw. `data` is JSON:

| source / kind | data |
|---|---|
| system / running, locked | |
| window / focus | app, title, url, url_choices |
| input / counts | keys, clicks, scrolls (wheel steps), scroll_ms (time spent scrolling), moved_px, first_key (up to 10 s, one place) |
| herdr / focus, agent | space, tab, tab_id, terminal; focus also program (`nvim`, or `herdr:review` for a mod); agent also app, state |
| claude / session | session, origin, terminal, cwd, repo, status |
| claude / prompt, turn, interrupt, denial, question | session, origin, repo, branch; prompt: human, how, chars; denial: why; question: tool |

`presence`: `active` has input at most 2 minutes apart, `quiet` is a longer gap (maybe reading), `away`
starts at 10 minutes, except in front of `passive_ok` pages such as calls.

## Limits

- URLs come from Firefox's history, matched by page title. If several pages share a title, the last
  visited one wins; `url_choices` is how many there were, 0 means not found.
- Focus is sampled once a second, so shorter switches can be missed.
- Claude deletes old transcripts; what was imported stays here.
