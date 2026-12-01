ARG GROK_BROWSER_BASE_IMAGE=mcr.microsoft.com/playwright/python:v1.61.0-noble
FROM mcr.microsoft.com/playwright:v1.65.0-noble AS adobe-node
FROM ${GROK_BROWSER_BASE_IMAGE}

ENV PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    TURNSTILE_HEADLESS=0 \
    TURNSTILE_CONCURRENCY=1 \
    CLOAKBROWSER_CACHE_DIR=/data/cloakbrowser \
    CLOAKBROWSER_AUTO_UPDATE=false

COPY --from=adobe-node /usr/bin/node /usr/local/bin/node
COPY --from=adobe-node /usr/lib/node_modules /usr/local/lib/node_modules
RUN ln -s /usr/local/lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm
WORKDIR /app
COPY grok-browser/adobe/package*.json ./adobe/
RUN cd adobe && PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 npm ci --omit=dev --ignore-scripts
COPY grok-browser/adobe ./adobe
COPY grok-browser/adobe_flow.py ./adobe_flow.py
COPY grok-browser/requirements.txt ./requirements.txt
RUN python -m pip install --no-cache-dir -r requirements.txt
COPY grok-browser/server.py ./server.py
COPY grok-browser/xai_flow.py grok-browser/oauth_device.py grok-browser/browser_sessions.py grok-browser/grok_relogin.py ./
COPY grok-browser/signup_errors.py grok-browser/network_diagnostics.py ./
COPY grok-browser/common ./common
COPY grok-browser/turnstile ./turnstile
COPY grok-browser/run-docker.sh ./run-docker.sh
RUN chmod +x ./run-docker.sh

# Optional macOS persona fonts (default persona). Apple system fonts are proprietary
# and must not be committed to git; only .gitkeep is tracked so clean checkouts build.
# Before building a production worker image with Mac fonts, sync the font files into
# grok-browser/mac-fonts/. Pass --build-arg REQUIRE_MAC_FONTS=1 to fail fast if empty.
ARG REQUIRE_MAC_FONTS=0
COPY grok-browser/mac-fonts.conf /etc/fonts/mac-only.conf
COPY grok-browser/mac-fonts/ /usr/local/share/fonts/mac/
RUN rm -f /usr/local/share/fonts/mac/.gitkeep \
    && if [ "$REQUIRE_MAC_FONTS" = "1" ] && [ -z "$(find /usr/local/share/fonts/mac -maxdepth 1 -type f ! -name '.*' -print -quit)" ]; then \
         echo "REQUIRE_MAC_FONTS=1 set but grok-browser/mac-fonts/ has no font files" >&2; exit 1; \
       fi \
    && mkdir -p /var/cache/fontconfig-mac \
    && fc-cache -f \
    && FONTCONFIG_FILE=/etc/fonts/mac-only.conf fc-cache -f

# Optional Windows persona fonts — if ADOBE_BROWSER_FINGERPRINT_PLATFORM=windows is set
# at runtime, provision the same way from a Windows machine's C:\Windows\Fonts\:
# COPY grok-browser/windows-fonts/ /usr/local/share/fonts/windows/
# RUN fc-cache -f

EXPOSE 8899
HEALTHCHECK --interval=15s --timeout=5s --start-period=30s --retries=4 \
  CMD python -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8899/health', timeout=3)"

CMD ["./run-docker.sh"]
