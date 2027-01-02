# Screenshots

Pebble Workbench 0.3.9-alpha on Windows 11, dark theme, 1920 × 1080, with a project made by `pebble new-project`.

## Workbench

A C watchapp open in the editor, running on the Pebble Time 2 (emery) emulator, with the Emulator panel at the width
it opens with. The Pebble logs show the build, install and the app's own log lines.

![The workbench with the editor, the emulator and the Pebble logs](workbench.png)

## Emulator controls

Each tab has situations to try with one click. **More** shows the exact values of a group.

The **Device** tab sets the battery and phone connection, the time and place, the display options and today's health
data.

![Emulator Device tab](emulator-device.png)

The **Phone** tab sends notifications, timeline pins and app messages, and sets the phone's battery and network.

![Emulator Phone tab](emulator-phone.png)

The **Sensors** tab drives the accelerometer and taps, and sends heart rate, compass, phone location, dictation and
microphone input.

![Emulator Sensors tab](emulator-sensors.png)

The **Plugins** tab sends data from built-in plugins, such as weather, music and calendar, to the watch.

![Emulator Plugins tab](emulator-plugins.png)

## New Pebble Project

File > New Pebble Project creates a C watchapp or watchface, an Alloy app, a package or a plugin in two steps. The
first, shown here, asks what to make; **Guide** opens its documentation. **Next** asks for the name, folder and
options, and **Command** shows the exact `pebble` command it runs.

![New Pebble Project window](new-project.png)

## Runtime Setup

Runtime Setup creates the Pebble-Dev WSL 2 environment, imports an archive, or checks a distribution you already
have ([setup guide](../setup.md#2-set-up-the-pebble-environment)). Here it is opened again with **Pebble > Runtime
Setup...** while Pebble-Dev is in use, so its title is **Switch runtime**.

![Runtime Setup window](runtime-setup.png)

## Pebble panel

The project, its platforms and the emulator state, then the environment in use with its version, available
updates and its checks.

![Pebble panel](pebble-panel.png)

## Welcome page

Recent projects, the ways to start one, and the environment in one line.

![Welcome page](welcome.png)
