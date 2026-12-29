package dev.orethium.phoneminer;

import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.graphics.Color;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.PowerManager;
import android.view.View;
import android.webkit.ValueCallback;
import android.webkit.JavascriptInterface;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Toast;
import android.widget.FrameLayout;
import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.io.ByteArrayOutputStream;
import java.net.HttpURLConnection;
import java.net.Proxy;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.Collections;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import org.json.JSONObject;

public final class MinerActivity extends Activity {
    private static final int DOCUMENT = 17;
    private static final String PAGE = "https://appassets.androidplatform.net/phone.html";
    private WebView browser;
    private ValueCallback<Uri[]> pending;
    private ThermalGuard thermal;
    private final ProofRelay relay = new ProofRelay();

    // The WebView never gets general networking. The only caller is the
    // pinned local document. Accept a token and optionally one solo proof.
    private final class ProofRelay {
        private final ExecutorService executor = Executors.newSingleThreadExecutor();
        private volatile boolean active;
        private volatile int current;
        private volatile HttpURLConnection connection;

        @JavascriptInterface public synchronized void cancel(int id) {
            if (id != current) return;
            current = 0;
            if (connection != null) connection.disconnect();
        }

        @JavascriptInterface public synchronized void post(int id, int port, String body) {
            if (!active || current != 0 || id < 1 || port < 1024 || port > 65535 ||
                    body == null || body.length() > 512 || executor.isShutdown()) return;
            current = id;
            executor.execute(() -> send(id,port,body));
        }

        private long number(JSONObject data, String key, long min, long max) throws Exception {
            Object value = data.get(key);
            if (!(value instanceof Integer || value instanceof Long)) throw new IOException();
            long n = ((Number)value).longValue();
            if (n < min || n > max) throw new IOException();
            return n;
        }

        private void send(int id, int port, String body) {
            int code = 0;
            String reply = "";
            HttpURLConnection http = null;
            try {
                JSONObject input = new JSONObject(body);
                String token = input.getString("token");
                if (!token.matches("[a-f0-9]{64}")) throw new IOException();
                JSONObject clean = new JSONObject().put("token",token);
                if (input.length() == 4) {
                    clean.put("nonce",number(input,"nonce",1,9007199254740991L));
                    clean.put("epoch",number(input,"epoch",0,9007199254740991L));
                    clean.put("solution",number(input,"solution",0,4294967295L));
                } else if (input.length() != 1) throw new IOException();
                byte[] encoded = clean.toString().getBytes(StandardCharsets.UTF_8);
                URL target = new URL("http://127.0.0.1:" + port + "/api/mining/worker");
                http = (HttpURLConnection)target.openConnection(Proxy.NO_PROXY);
                http.setInstanceFollowRedirects(false);
                http.setUseCaches(false);
                http.setConnectTimeout(3000);
                http.setReadTimeout(4000);
                http.setRequestMethod("POST");
                http.setDoOutput(true);
                http.setRequestProperty("Content-Type","application/json");
                http.setFixedLengthStreamingMode(encoded.length);
                synchronized (this) {
                    if (!active || id != current) return;
                    connection = http;
                }
                try (OutputStream out = http.getOutputStream()) {
                    if (!active || id != current) return;
                    out.write(encoded);
                }
                code = http.getResponseCode();
                if (code >= 300 && code < 400) throw new IOException();
                try (InputStream in = code == 200 ? http.getInputStream() : http.getErrorStream()) {
                    if (in == null) throw new IOException();
                    ByteArrayOutputStream bytes = new ByteArrayOutputStream();
                    byte[] chunk = new byte[512];
                    int count;
                    while ((count = in.read(chunk)) != -1) {
                        if (!active || id != current || bytes.size() + count > 4096) throw new IOException();
                        bytes.write(chunk,0,count);
                    }
                    reply = bytes.toString("UTF-8");
                }
            } catch (Exception ignored) {
                code = 0;
            } finally {
                if (http != null) http.disconnect();
                connection = null;
            }
            final String callback = "window.othRelayResult && window.othRelayResult(" +
                id + "," + code + "," + JSONObject.quote(reply) + ")";
            runOnUiThread(() -> {
                synchronized (this) {
                    if (!active || current != id || browser == null) return;
                    current = 0;
                    browser.evaluateJavascript(callback,null);
                }
            });
        }
    }

    // Keep API 29 types in a separate class so Android 9 can use the bounded worker.
    private final class ThermalGuard {
        private final PowerManager power = getSystemService(PowerManager.class);
        private final PowerManager.OnThermalStatusChangedListener listener = this::send;
        void attach() {
            power.addThermalStatusListener(getMainExecutor(),listener);
            refresh();
        }
        void detach() { power.removeThermalStatusListener(listener); }
        void refresh() { send(power.getCurrentThermalStatus()); }
        private void send(int level) {
            String state=level>=PowerManager.THERMAL_STATUS_SEVERE?"hot":
                level>=PowerManager.THERMAL_STATUS_MODERATE?"warm":"nominal";
            if (browser!=null) browser.evaluateJavascript(
                "window.othThermal && window.othThermal('"+state+"')",null);
        }
    }

    @Override protected void onCreate(Bundle state) {
        super.onCreate(state);
        WebView.setWebContentsDebuggingEnabled(false);
        browser = new WebView(this);
        FrameLayout frame = new FrameLayout(this);
        frame.setBackgroundColor(Color.rgb(11,18,35));
        frame.addView(browser, new FrameLayout.LayoutParams(-1,-1));
        browser.setBackgroundColor(Color.rgb(11,11,22));
        browser.setSaveEnabled(false);
        browser.setImportantForAutofill(View.IMPORTANT_FOR_AUTOFILL_NO_EXCLUDE_DESCENDANTS);
        if (Build.VERSION.SDK_INT >= 35) {
            frame.setOnApplyWindowInsetsListener((v,insets) -> {
                android.graphics.Insets pad = insets.getInsets(
                    android.view.WindowInsets.Type.systemBars() |
                    android.view.WindowInsets.Type.displayCutout() |
                    android.view.WindowInsets.Type.ime());
                v.setPadding(pad.left,pad.top,pad.right,pad.bottom);
                return android.view.WindowInsets.CONSUMED;
            });
        }
        WebSettings settings = browser.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(false);
        settings.setAllowFileAccess(false);
        settings.setBlockNetworkLoads(true);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        settings.setCacheMode(WebSettings.LOAD_NO_CACHE);
        browser.addJavascriptInterface(relay,"OthRelay");
        browser.setWebViewClient(new WebViewClient() {
            @Override public void onPageFinished(WebView v, String url) {
                if (PAGE.equals(url) && thermal!=null) thermal.refresh();
            }
            @Override public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest req) {
                return true;
            }
            @Override public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest req) {
                if (PAGE.equals(req.getUrl().toString()) && req.isForMainFrame()) {
                    try {
                        return new WebResourceResponse("text/html","UTF-8",200,"OK",
                            Collections.singletonMap("Cache-Control","no-store"),getAssets().open("phone.html"));
                    } catch (IOException ignored) {}
                }
                return new WebResourceResponse("text/plain","UTF-8",403,"Blocked",
                    Collections.emptyMap(), new ByteArrayInputStream(new byte[0]));
            }
        });
        browser.setWebChromeClient(new WebChromeClient() {
            @Override public boolean onShowFileChooser(WebView web, ValueCallback<Uri[]> result,
                    FileChooserParams params) {
                if (pending != null) pending.onReceiveValue(null);
                pending = result;
                Intent choose = new Intent(Intent.ACTION_OPEN_DOCUMENT);
                choose.addCategory(Intent.CATEGORY_OPENABLE);
                choose.setType("*/*");
                choose.putExtra(Intent.EXTRA_LOCAL_ONLY,true);
                choose.putExtra(Intent.EXTRA_MIME_TYPES,new String[]{
                    "application/json","text/plain","image/png","image/jpeg","image/webp"});
                try {
                    startActivityForResult(choose,DOCUMENT);
                } catch (ActivityNotFoundException error) {
                    pending.onReceiveValue(null);
                    pending = null;
                    Toast.makeText(MinerActivity.this,"Paste the desktop request instead",Toast.LENGTH_SHORT).show();
                }
                return true;
            }
        });
        setContentView(frame);
        frame.requestApplyInsets();
        if (Build.VERSION.SDK_INT>=29) thermal=new ThermalGuard();
        browser.loadUrl(PAGE);
    }

    @Override protected void onActivityResult(int request, int result, Intent data) {
        super.onActivityResult(request,result,data);
        if (request != DOCUMENT || pending == null) return;
        Uri selected = result == RESULT_OK && data != null ? data.getData() : null;
        pending.onReceiveValue(selected != null && "content".equals(selected.getScheme())
                ? new Uri[]{selected} : null);
        pending = null;
    }

    @Override protected void onPause() {
        relay.active = false;
        relay.cancel(relay.current);
        if (thermal!=null) thermal.detach();
        if (browser != null) {
            browser.evaluateJavascript("window.stopOthWork && window.stopOthWork()",null);
            browser.onPause();
        }
        super.onPause();
    }

    @Override protected void onResume() {
        super.onResume();
        relay.active = true;
        if (browser != null) browser.onResume();
        if (thermal!=null) thermal.attach();
    }

    @Override protected void onDestroy() {
        relay.active = false;
        relay.cancel(relay.current);
        relay.executor.shutdownNow();
        if (pending != null) pending.onReceiveValue(null);
        pending = null;
        if (browser != null) browser.destroy();
        browser=null;
        super.onDestroy();
    }
}
