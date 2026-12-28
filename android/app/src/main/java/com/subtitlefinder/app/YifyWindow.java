package com.subtitlefinder.app;

import android.app.Activity;
import android.app.Dialog;
import android.os.Handler;
import android.os.Looper;
import android.view.ViewGroup;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.LinearLayout;
import org.json.JSONObject;

final class YifyWindow {
    private static YifyWindow active;
    private final String id, target, script;
    private final WebView web;
    private final Dialog dialog;
    private final AvLogin.PageReceiver receiver;
    private final Handler handler = new Handler(Looper.getMainLooper());
    private boolean loaded, challenge;

    static void open(Activity activity, String id, String url, AvLogin.PageReceiver receiver) {
        if (active != null || activity.isFinishing() || activity.isDestroyed() ||
            !((androidx.lifecycle.LifecycleOwner) activity).getLifecycle().getCurrentState()
                .isAtLeast(androidx.lifecycle.Lifecycle.State.RESUMED) ||
            !url.matches("https://yifysubtitles\\.ch/(ajax/search/\\?mov=[^&#]+|movie-imdb/tt[0-9]{5,12}|subtitles/[a-zA-Z0-9_.%-]+)")) {
            receiver.accept("{\"error\":\"请在前台重新打开 YIFY\"}", "");
            return;
        }
        try (java.io.InputStream input = activity.getAssets().open("public/yify-page.js");
             java.util.Scanner scanner = new java.util.Scanner(input, "UTF-8").useDelimiter("\\A")) {
            new YifyWindow(activity, id, url, scanner.next(), receiver);
        } catch (Exception e) {
            if (active != null) active.fail("YIFY 窗口打开失败");
            else receiver.accept("{\"error\":\"YIFY 窗口打开失败\"}", "");
        }
    }

    static void stop(String id) {
        if (active != null && active.id.equals(id)) active.fail("YIFY 验证已取消");
    }

    private YifyWindow(Activity activity, String id, String url, String script, AvLogin.PageReceiver receiver) {
        this.id = id;
        this.receiver = receiver;
        target = url;
        this.script = script;
        dialog = new Dialog(activity, android.R.style.Theme_Material_Light_NoActionBar);
        web = new WebView(activity);
        active = this;
        web.getSettings().setAllowFileAccess(false);
        web.getSettings().setAllowContentAccess(false);
        web.getSettings().setJavaScriptEnabled(true);
        web.getSettings().setDomStorageEnabled(true);
        web.setWebViewClient(new WebViewClient() {
            @Override public boolean shouldOverrideUrlLoading(WebView view, android.webkit.WebResourceRequest request) {
                return request.isForMainFrame() && !url.equals(request.getUrl().toString());
            }
            @Override public void onPageStarted(WebView view, String current, android.graphics.Bitmap icon) {
                loaded = challenge = false;
                if (!url.equals(current)) fail("YIFY 页面已变化");
            }
            @Override public void onReceivedHttpError(WebView view, android.webkit.WebResourceRequest request,
                                                      android.webkit.WebResourceResponse response) {
                if (!request.isForMainFrame() || active != YifyWindow.this) return;
                if (response.getResponseHeaders() != null) {
                    for (java.util.Map.Entry<String,String> header : response.getResponseHeaders().entrySet()) {
                        if ("cf-mitigated".equalsIgnoreCase(header.getKey()) && "challenge".equalsIgnoreCase(header.getValue()))
                            challenge = true;
                    }
                }
                if (challenge) reveal();
                else if (response.getStatusCode() != 403) fail("YIFY HTTP " + response.getStatusCode());
            }
            @Override public void onReceivedError(WebView view, android.webkit.WebResourceRequest request,
                                                    android.webkit.WebResourceError error) {
                if (request.isForMainFrame()) fail("YIFY 页面加载失败");
            }
            @Override public void onPageFinished(WebView view, String current) {
                if (active == YifyWindow.this && url.equals(current) && url.equals(view.getUrl())) loaded = true;
            }
        });
        dialog.setOnCancelListener(d -> stop(id));
        ViewGroup root = activity.findViewById(android.R.id.content);
        web.setImportantForAccessibility(WebView.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS);
        root.addView(web, 0, new ViewGroup.LayoutParams(1, 1));
        web.loadUrl(url);
        handler.postDelayed(this::poll, 350);
        handler.postDelayed(() -> fail("YIFY 验证超时"), 295000);
    }

    private void reveal() {
        if (dialog.isShowing() || active != this) return;
        if (web.getParent() instanceof ViewGroup) ((ViewGroup)web.getParent()).removeView(web);
        web.setImportantForAccessibility(WebView.IMPORTANT_FOR_ACCESSIBILITY_AUTO);
        LinearLayout box = new LinearLayout(web.getContext());
        box.setOrientation(LinearLayout.VERTICAL);
        Button close = new Button(web.getContext());
        close.setText("取消 YIFY 验证");
        close.setOnClickListener(v -> stop(id));
        box.addView(close);
        box.addView(web, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1));
        dialog.setContentView(box);
        dialog.show();
    }

    private void poll() {
        if (active != this) return;
        if (!loaded || challenge || !target.equals(web.getUrl())) {
            handler.postDelayed(this::poll, 400);
            return;
        }
        web.evaluateJavascript(script, value -> {
            if (active != this) return;
            if (!loaded || !target.equals(web.getUrl())) { handler.postDelayed(this::poll, 400); return; }
            try {
                JSONObject page = new JSONObject(value);
                if (page.optBoolean("challenge")) reveal();
                else if (!page.optBoolean("pending")) { finish(value); return; }
                handler.postDelayed(this::poll, 400);
            } catch (Exception e) { fail("YIFY 未返回有效页面"); }
        });
    }

    private void fail(String message) { finish("{\"error\":" + JSONObject.quote(message) + "}"); }
    private void finish(String value) {
        if (active != this) return;
        active = null;
        handler.removeCallbacksAndMessages(null);
        if (dialog.isShowing()) dialog.dismiss();
        if (web.getParent() instanceof ViewGroup) ((ViewGroup)web.getParent()).removeView(web);
        web.stopLoading();
        web.destroy();
        receiver.accept(value, "");
    }
}
