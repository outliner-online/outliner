# Android Chrome IME check for #6232

One isolated test uses a dedicated Android Emulator. Select `ANDROID_IME_MODE=manual` for the attended procedure or `ANDROID_IME_MODE=auto` for native UI taps. Local runs default to manual. CI requires an explicit choice. The usual Chromium suite does not collect this test. Review the evidence before accepting REQ-009.

## Prepare

1. Use a host with an approved Android SDK, a booted phone AVD with Chrome stable (`com.android.chrome`) and an English on-screen keyboard. Use portrait, default zoom, a docked keyboard and no hardware keyboard passthrough. Enable visible touch indicators and key previews. Use a clean test profile without accounts, notifications or private data. Finish Chrome onboarding and leave one tab at `about:blank`.
2. Start the checkout's normal local E2E services with the test environment. Use only a dedicated test instance. The same host must run adb and the services. The test uses the existing emulator login and SeedClient to seed a unique ordinary project with “sun north” and “sun south”. It temporarily reverses localhost ports 7090, 7091, 7093, 57000, 57070, 58080, 59099 and 59200. Existing reverse mappings cause a failure instead of being replaced.
3. From `client/`, check the serial and run the isolated config. Substitute the serial of the dedicated emulator.

```sh
adb devices -l
export ANDROID_SERIAL=emulator-5554
export ANDROID_IME_MODE=manual
adb -s "$ANDROID_SERIAL" shell dumpsys input_method | grep 'mInputShown='
npx --no-install playwright test --config android/playwright.config.ts
```

The check requires an explicit IME visibility flag. If the image does not expose it, stop and validate a visibility source for that image before proceeding. A viewport resize is insufficient.

## Headless candidate

Use an isolated Linux x64 host with accessible KVM, or an approved one-off GitHub runner on `ubuntu-24.04` outside the standard E2E container. The OS label rolls forward. Record the actual runner image version. Candidate device: Pixel 6, API 35, `system-images;android-35;google_apis_playstore;x86_64` revision 9, Chrome stable, Gboard (`com.google.android.inputmethod.latin`), en-US lowercase QWERTY, portrait, no floating keyboard. Record the exact AVD fingerprint and app versions on first validation. Use a provisioned test-only AVD with first-run prompts completed, app updates disabled, and the keyboard configured to appear. An SDK platform alone does not provide that AVD. Do not accept licenses or dismiss consent dialogs in automation.

From `client/`, after the local services and dedicated emulator are ready, use the serial of that emulator:

```sh
emulator -accel-check
adb devices -l
export ANDROID_SERIAL=emulator-5554
adb -s "$ANDROID_SERIAL" shell getprop sys.boot_completed
adb -s "$ANDROID_SERIAL" shell settings get secure default_input_method
ANDROID_IME_MODE=auto npx --no-install playwright test --config android/playwright.config.ts
```

For a pre-provisioned AVD a candidate launch command is `emulator -avd SearchApi35 -no-window -no-audio -no-snapshot-save -gpu swiftshader -accel on`. Boot must finish and Chrome must be foreground on the single fresh tab. Keep the Android SDK and emulator on the same host as the test. No workflow is installed here.

The automated driver reads a new Android UI Automator multi-window dump before every tap. It requires focused Chrome, the expected IME state, the Gboard input-method window for typing, a single labelled key and its QWERTY neighbours, valid screen bounds and an unobscured centre. It sends only native coordinate taps and Android Back for the hidden pass. A reload between passes starts an empty search. Missing accessibility keys, changed labels, overlays and unexpected input fail the run. Do not substitute hard-coded coordinates or switch to manual within a failed run.

Review each `tap-N.xml` and `tap-N.png` against `run.jsonl`. Confirm the six letter taps land inside the corresponding visible Gboard keys, and compare trusted input transitions, before/after images, the two target changes, IME state and close-tap height on each pass. Reject incomplete or contradictory evidence. The XML and screenshots can contain unrelated device UI. Use only the clean dedicated profile, retaining evidence privately. If the AVD image or keyboard exposes no keys, the candidate remains unverified.

## Manual operation and review

Follow the terminal prompts, waiting for each capture. Record the emulator screen from before opening the launcher until after dismissal in each pass. Use the Emulator recording controls or run the following in another terminal with the same serial, stopping with Ctrl+C for each pass. Use a fresh filename for each recording.

```sh
adb -s "$ANDROID_SERIAL" shell screenrecord /sdcard/visible.mp4
adb -s "$ANDROID_SERIAL" pull /sdcard/visible.mp4
```

- Tap Page actions → Find and Replace. Tap the query, clear any previous query with the on-screen backspace key, then tap **s**, **u**, **n** on the visible keyboard one key per prompt. Use only the keyboard UI. Pasting, host typing, text injection and simulated input are invalid.
- Check two hits. Tap Next, then Previous. Verify the highlighted target changes and returns. Keep the keyboard visible for these steps. In pass one tap × with the IME visible.
- Repeat from the launcher for pass two. Hide the IME with Android Back, wait for the prompt and tap ×. Save this recording as `hidden.mp4`.

Keep both videos with the PNG files and `run.jsonl` under the printed evidence directory in `logs/android-search/`. Inspect the videos for actual key taps, the two highlight transitions, keyboard visibility at each × tap and successful dismissal. Compare the regular route, targets and keyboard state to the log. Record reviewer verdict, tested commit, any working-tree changes, Android build, Chrome version and IME. Missing or ambiguous evidence leaves acceptance pending. Keep captures local.
