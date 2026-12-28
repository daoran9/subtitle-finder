package com.subtitlefinder.app;

import android.app.Activity;
import android.app.Dialog;
import android.webkit.CookieManager;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.view.ViewGroup;
import android.widget.Button;
import android.widget.LinearLayout;
import com.getcapacitor.JSObject;
import com.getcapacitor.PluginCall;
import java.util.UUID;

final class AvLogin {
    private static final String SITE = "https://www.avsubtitles.com/";
    interface Receiver { void accept(String id, String cookie) throws Exception; }

    // 只清除登录站点的会话，不能清空 Capacitor 本身的浏览数据。
    private static void clear(CookieManager jar) {
        String current = jar.getCookie(SITE);
        if (current == null) return;
        for (String pair : current.split(";")) {
            String name = pair.split("=", 2)[0].trim();
            String expired = name + "=; Max-Age=0; Path=/; Secure";
            jar.setCookie(SITE, expired);
            jar.setCookie(SITE, expired + "; Domain=avsubtitles.com");
        }
    }

    interface PageReceiver { void accept(String page, String cookie); }

    private static String currentCookie;
    private static AvLogin active;

    static void stop(String id, boolean reset) {
        if (active != null && (reset || active.id.equals(id))) active.cancel();
        if (reset) {
            currentCookie = null;
            clear(CookieManager.getInstance());
            CookieManager.getInstance().flush();
        }
    }

    static void read(Activity activity, String id, String url, String cookie, String download, String mode, PageReceiver receiver) {
        if (!url.matches("https://www\\.avsubtitles\\.com/(|profile/|search_results\\.php\\?.*|movie\\d+/[^?#]+)")) {
            receiver.accept("{\"error\":\"原站地址不匹配\"}", "");
            return;
        }
        // 部分机型关闭原站 Dialog 后焦点标志仍为 false。用前台生命周期和锁屏状态核对。
        android.app.KeyguardManager lock = (android.app.KeyguardManager) activity.getSystemService(Activity.KEYGUARD_SERVICE);
        android.os.PowerManager power = (android.os.PowerManager) activity.getSystemService(Activity.POWER_SERVICE);
        if (activity.isFinishing() || activity.isDestroyed() || active != null ||
            !(activity instanceof androidx.lifecycle.LifecycleOwner) ||
            !((androidx.lifecycle.LifecycleOwner) activity).getLifecycle().getCurrentState()
                .isAtLeast(androidx.lifecycle.Lifecycle.State.RESUMED) ||
            !power.isInteractive() || lock.isKeyguardLocked()) {
            receiver.accept("{\"error\":\"请在前台打开原站页面\"}", "");
            return;
        }
        new AvLogin(activity, id, null, null, receiver, url, cookie, download, mode);
    }

    static void show(Activity activity, PluginCall call, Receiver receiver) {
        if (active != null) { call.reject("请先完成当前原站操作"); return; }
        new AvLogin(activity, "", call, receiver, null, SITE + "login.php", "", "", "verify");
    }

    private final Activity activity;
    private final Dialog dialog;
    private final WebView web;
    private final ViewGroup root;
    private final PluginCall call;
    private final Receiver login;
    private final PageReceiver page;
    private final String id, target, download, mode;
    private final CookieManager jar = CookieManager.getInstance();
    private final android.os.Handler handler = new android.os.Handler(android.os.Looper.getMainLooper());
    private boolean loading, inspecting, downloading;
    private int unknown;

    private AvLogin(Activity activity, String id, PluginCall call, Receiver login, PageReceiver page,
                    String target, String saved, String download, String mode) {
        this.activity = activity;
        this.id = id;
        this.call = call;
        this.login = login;
        this.page = page;
        this.target = target;
        this.download = download;
        this.mode = mode;
        dialog = new Dialog(activity, android.R.style.Theme_Material_Light_NoActionBar);
        root = activity.findViewById(android.R.id.content);
        web = new WebView(activity);
        active = this;
        // 仅首次恢复或更换账号时重建站点会话，页面之间保留原站写入的 Cookie 属性。
        if (call != null || !saved.equals(currentCookie)) {
            clear(jar);
            for (String pair : saved.split(";")) {
                if (pair.contains("=")) jar.setCookie(SITE, pair.trim() + "; Path=/; Secure; HttpOnly");
            }
            currentCookie = null;
        }
        jar.setAcceptThirdPartyCookies(web, false);
        web.getSettings().setAllowFileAccess(false);
        web.getSettings().setAllowContentAccess(false);
        web.getSettings().setSaveFormData(false);
        web.getSettings().setJavaScriptEnabled(true);
        web.getSettings().setCacheMode(android.webkit.WebSettings.LOAD_NO_CACHE);
        web.setWebViewClient(new WebViewClient() {
            @Override public boolean shouldOverrideUrlLoading(WebView view, String url) {
                return !url.startsWith(SITE);
            }
            @Override public void onPageStarted(WebView view, String url, android.graphics.Bitmap icon) {
                loading = true;
                if (!url.startsWith(SITE)) cancel();
            }
            @Override public void onPageFinished(WebView view, String url) {
                if (active != AvLogin.this || !url.equals(web.getUrl())) return;
                loading = false;
                inspect();
            }
            @Override public void onReceivedError(WebView view, android.webkit.WebResourceRequest req,
                                                    android.webkit.WebResourceError error) {
                if (req.isForMainFrame() && active == AvLogin.this && !downloading) fail("原站页面加载失败");
            }
        });
        dialog.setOnCancelListener(d -> cancel());
        activity.getApplication().registerActivityLifecycleCallbacks(lifecycle);
        if ("verify".equals(mode)) reveal();
        else {
            web.setAlpha(0);
            web.setImportantForAccessibility(WebView.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS);
            root.addView(web, 0, new ViewGroup.LayoutParams(1, 1));
        }
        web.loadUrl(target);
        handler.postDelayed(new Runnable() {
            public void run() {
                if (active != AvLogin.this || downloading) return;
                inspect();
                if (active == AvLogin.this) handler.postDelayed(this, 1000);
            }
        }, 1000);
        if (page != null) handler.postDelayed(this::cancel, 295000);
    }

    private final android.app.Application.ActivityLifecycleCallbacks lifecycle =
        new android.app.Application.ActivityLifecycleCallbacks() {
            public void onActivityDestroyed(Activity a) { if (a == activity) cancel(); }
            public void onActivityStopped(Activity a) {}
            public void onActivityStarted(Activity a) {}
            public void onActivityResumed(Activity a) {}
            public void onActivityPaused(Activity a) {}
            public void onActivityCreated(Activity a, android.os.Bundle b) {}
            public void onActivitySaveInstanceState(Activity a, android.os.Bundle b) {}
        };

    private void reveal() {
        if (dialog.isShowing() || active != this) return;
        if (activity.isFinishing() || activity.isDestroyed()) { cancel(); return; }
        root.removeView(web);
        web.setAlpha(1);
        web.setImportantForAccessibility(WebView.IMPORTANT_FOR_ACCESSIBILITY_AUTO);
        LinearLayout container = new LinearLayout(activity);
        container.setOrientation(LinearLayout.VERTICAL);
        Button close = new Button(activity);
        close.setText(call != null ? "取消登录" : "关闭原站");
        close.setOnClickListener(v -> cancel());
        container.addView(close);
        container.addView(web, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1));
        dialog.setContentView(container);
        dialog.show();
    }

    private String script(String file) throws Exception {
        try (java.io.InputStream input = activity.getAssets().open("public/" + file);
             java.util.Scanner scanner = new java.util.Scanner(input, "UTF-8").useDelimiter("\\A")) {
            return scanner.next();
        }
    }

    private void inspect() {
        if (active != this || loading || inspecting || downloading) return;
        String url = web.getUrl();
        if (url == null || !url.startsWith(SITE)) return;
        inspecting = true;
        try {
            web.evaluateJavascript(script("av-page.js"), value -> {
                inspecting = false;
                if (active != this || loading || !url.equals(web.getUrl())) return;
                try {
                    org.json.JSONObject info = value != null && value.startsWith("{") ? new org.json.JSONObject(value) : null;
                    if (info != null && info.optBoolean("challenge")) {
                        if ("quiet".equals(mode)) { finish(); page.accept(value, ""); }
                        else reveal();
                        return;
                    }
                    if (info == null || (page != null && !url.equals(target) && !url.startsWith(SITE + "login"))) {
                        if (page != null && ++unknown > 12) fail("未识别原站页面，请稍后重试");
                        return;
                    }
                    boolean signed = info.optBoolean("signed");
                    if (call != null && !signed) return;
                    if (url.equals(target) && ("signed".equals(download) ? signed :
                        "guest".equals(download) && !signed && info.optBoolean("guest"))) {
                        downloading = true;
                        String action = "window.__subtitleFile=null;(" + script("av-download.js")
                            + ").then(file=>window.__subtitleFile=file,()=>window.__subtitleFile={error:'原站下载中断'});void 0";
                        web.evaluateJavascript(action, ignored -> waitForFile(info));
                    } else complete(info);
                } catch (Exception error) { cancel(); }
            });
        } catch (Exception error) { cancel(); }
    }

    private void waitForFile(org.json.JSONObject info) {
        if (active != this) return;
        if (!target.equals(web.getUrl())) { cancel(); return; }
        web.evaluateJavascript("window.__subtitleFile || null", value -> {
            if (active != this) return;
            if ("null".equals(value)) { handler.postDelayed(() -> waitForFile(info), 250); return; }
            try {
                info.put("file", new org.json.JSONObject(value));
                complete(info);
            } catch (Exception error) { cancel(); }
        });
    }

    private void complete(org.json.JSONObject info) throws Exception {
        String cookie = jar.getCookie(SITE);
        currentCookie = cookie == null ? "" : cookie;
        if (page != null) {
            finish();
            page.accept(info.toString(), currentCookie);
        } else if (!currentCookie.isEmpty()) {
            String key = UUID.randomUUID().toString();
            login.accept(key, currentCookie);
            JSObject response = new JSObject();
            response.put("id", key);
            finish();
            call.resolve(response);
        }
    }

    private void finish() {
        active = null;
        activity.getApplication().unregisterActivityLifecycleCallbacks(lifecycle);
        handler.removeCallbacksAndMessages(null);
        if (dialog.isShowing()) dialog.dismiss();
        if (web.getParent() instanceof ViewGroup) ((ViewGroup) web.getParent()).removeView(web);
        web.stopLoading();
        web.destroy();
    }

    private void cancel() { fail(downloading ? "下载已中断，请核对原站记录" : "原站验证未完成"); }

    private void fail(String message) {
        if (active != this) return;
        finish();
        if (page != null) page.accept("{\"error\":\"" + message + "\"}", "");
        else call.resolve(new JSObject());
    }
}
