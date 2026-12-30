# Older changes
## 0.5.0
- (@webbummler) Add storage heater support and selectable PID or Slow PID temperature control for panel and storage heaters.
- (@webbummler) Add support for reading and editing weekly programs and one-time timers.
- (@webbummler) Show relative humidity reported by Wi-Fi sockets.

## 0.4.0
- (@SmarthomeElektroniker) Add vis 1 widgets (set millheater) and ready-made vis views in vis-templates.

## 0.3.1

- (@SmarthomeElektroniker) Device Manager: derive the heating indicator per device type. Oil heaters show heating (current power > 0) and the set heating level instead of the control signal, which stays at 100 % there.
- (@SmarthomeElektroniker) Accept both `value` and `heating_level_percentage` when reading the oil heater power level.
- (@SmarthomeElektroniker) Treat the time-zone offset as optional: if a firmware does not support it or fails to answer (e.g. HTTP 503 from firmware 0x260422), it is logged once and no longer polled until the firmware changes; the device stays online.
- (@SmarthomeElektroniker) Fix an additional error log entry for every failed API request.
- (@webbummler) Update project dependencies.

## 0.3.0

- (@SmarthomeElektroniker) Add Device Manager cards for everyday operation: device status, on/off control, heating indicator, operating mode, target temperature and heating power.

## 0.2.5

- (@webbummler) Add child-lock, commercial-lock and cloud-communication controls.
- (@webbummler) Add open-window detection and predictive heating configuration.
- (@webbummler) Add Comfort, Sleep and Away temperature presets.
- (@webbummler) Add PID controller settings for panel heaters.
- (@webbummler) Add time-zone offset and vacation-period settings.
- (@webbummler) Extend device information and status data points.
- (@webbummler) Improve device management, communication reliability and data cleanup.
- (@webbummler) Update project dependencies.

## 0.2.4

- Device custom names can now be changed directly via ioBroker. Input validation ensures names contain 1–32 characters.

## 0.2.3

- Improve security and reliability of API communication and logging.
- Improve device identification and replacement handling, including after adapter restarts.
- Improve management of historical device data while protecting active devices and their existing values.
- Ensure consistent handling of the operating mode reported by the Mill API.
- Extend integration tests for security, reliability and device management.

## 0.2.2

- Improve API security and reliability: external response data is sanitized before logging, response sizes and total request durations are limited, and pending state changes are capped at 10 per device.

## 0.2.1

- Update dependencies.

## 0.2.0

- **BREAKING:** The adapter now supports multiple Mill devices within a single instance. The configuration and device data point structure have changed. Existing scripts and visualizations may need to be adapted.
- Introduce per-device handling for status, polling and control.
- Identify physical devices by MAC address, including recognition after an IP address change.
- Handle device replacement and previously known devices.
- Add the `pollWhenOff` option to control polling while a heater is switched off.
- Improve device-specific state handling and write operations.
- Improve configuration validation and polling behaviour.

### 0.1.15

- Use `setStateChanged()` for regular state updates to avoid unnecessary database writes and state change events.
- Keep `setState()` for explicit state reset operations.

### 0.1.14

* Improved API connection handling and connection status updates.
* Reduced repeated log messages during connection failures and timeouts.

### 0.1.13

* Fixed handling of the `OFF` operation mode.
* Corrected translations in several languages.

### 0.1.12

* Replaced interval-based polling with timeout-based scheduling.
* Renamed polling timer properties to match their corresponding update methods.
* Pin ESLint to version 9 to avoid dependency conflicts with eslint-plugin-import.
* Dependencies have been updated.

### 0.1.11

* Added automatic detection of heater replacement using the MAC address. Device state values are reset while state objects and the connection status are preserved.
* Dependencies have been updated.

### 0.1.10

* Added support for socket and convection heaters.
* Fixed reading of the limited heating power for panel heaters.### 0.1.9

* Added multilingual translations for state names in all supported languages to improve readability and satisfy ioBroker object validation requirements.

### 0.1.8

* Added maximum values for polling intervals to prevent excessively long intervals. The fast polling interval is limited to a maximum of 1 hour, while the slow polling interval is limited to a maximum of 24 hours.
* Added hostname configuration and made various editorial improvements.

### 0.1.7

* Simplified validation of the configured IPv4 address.
* Made editorial improvements to the documentation and configuration text.

### 0.1.5

* Applied RepoChecker recommendations and made npm-related adjustments.

### 0.1.4

* Updated TypeScript to version 6.

### 0.1.3

* Further adjustments based on RepoChecker recommendations.

### 0.1.2

* Further adjustments based on RepoChecker recommendations.

### 0.1.1

* Adjustments based on RepoChecker recommendations.

### 0.1.0

* First feature-complete development release with improved API handling, validation, polling and object structure.

### 0.0.5

* Improved startup handling if the initial status request fails.

### 0.0.4

* Protected API requests against parallel access.
* Properly handled pending and running API requests when shutting down the adapter.
* Updated `info.connection`.
* Updated support for Node.js 22.
* Updated dependencies and TypeScript configuration for Node.js 22.

### 0.0.3

* Added configurable API request timeout.
* Added validation of the fast and slow polling intervals based on the configured API request timeout.

### 0.0.2

* Improved object structure.
* Removed additional device object for individual heaters.
* Each adapter instance is assigned to a single heater.
* Added `info.connection`.

### 0.0.1

* First version.
* Integrated the local Mill Heater API.
* Added reading of status, control status and settings.