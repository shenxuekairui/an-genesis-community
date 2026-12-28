# AN Genesis · Third-party notices

Copyright 2026 AN Genesis contributors

Original AN Genesis source code and artwork are licensed under the
[Apache License, Version 2.0](LICENSE). Third-party components retain
their respective licenses.

## Gradle Wrapper

The [Gradle](https://gradle.org/) wrapper files in `android/` include
`gradlew`, `gradlew.bat` and `gradle/wrapper/gradle-wrapper.jar`. They are
distributed under the [Apache License, Version 2.0](LICENSE). The wrapper
configuration selects Gradle 8.14.3 and pins the distribution checksum.

- `gradlew` — Copyright © 2015-2021 the original authors.
- `gradlew.bat` — Copyright 2015 the original author or authors.
- `gradle/wrapper/gradle-wrapper.jar` includes its license in `META-INF/LICENSE`.

## Capacitor Android template

The Android project is based on the [Capacitor](https://github.com/ionic-team/capacitor)
8.7.2 template distributed with `@capacitor/cli`. AN Genesis adapts the app
configuration, native code and resources. The following license covers the
Capacitor template material.

```text
MIT License

Copyright (c) 2017-present Drifty Co.

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## Dependencies installed during setup

The npm and Android builds resolve additional third-party packages.
See `package-lock.json` for npm package versions and license metadata,
and `android/build.gradle`, `android/app/build.gradle` and
`android/variables.gradle` for Android dependencies. Their licenses and
notices accompany the respective packages.
