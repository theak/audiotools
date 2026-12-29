# Audio tools

The source of [audio.aks.zone](https://audio.aks.zone): a landing page and four audio tools that run entirely in the browser.

| Path | What it is |
| --- | --- |
| [`/looper`](https://audio.aks.zone/looper/) | Loop recorder for song ideas, with overdubs and WAV export |
| [`/bassamp`](https://audio.aks.zone/bassamp/) | Bass amp with cabinets, pedals, presets and a latency test |
| [`/practicer`](https://audio.aks.zone/practicer/) | Loops and slows down sections of YouTube videos, and records you playing along |
| [`/tuner`](https://audio.aks.zone/tuner/) | Guitar and bass tuner |

The landing page also links to [16.aks.zone](https://16.aks.zone), a drum machine, synth sequencer and YouTube sampler that lives in [theak/sequencer](https://github.com/theak/sequencer).

There is no build step and no server. Songs, loops and settings are saved in your browser.

## Run it locally

```sh
python3 -m http.server 8765 --bind 127.0.0.1
```

Then open http://localhost:8765. The microphone and YouTube don't work from a `file://` page.

## Deploying

Pushing to `main` publishes the repo to audio.aks.zone through GitHub Pages.
