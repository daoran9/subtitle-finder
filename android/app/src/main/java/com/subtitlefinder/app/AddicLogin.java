package com.subtitlefinder.app;

import android.app.Activity;
import android.app.Dialog;
import android.os.Handler;
import android.os.Looper;
import android.webkit.CookieManager;
import android.webkit.WebResourceRequest;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.LinearLayout;
import org.json.JSONObject;

final class AddicLogin {
    private static final String SITE = "https://www.addic7ed.com/";
    private static AddicLogin active;
    private final String id;
    private final WebView web;
    private final Dialog dialog;
    private final AvLogin.PageReceiver receiver;
    private final Handler handler = new Handler(Looper.getMainLooper());
    private final CookieManager jar = CookieManager.getInstance();

    static void open(Activity activity, String id, AvLogin.PageReceiver receiver) {
        if (active != null || activity.isDestroyed() || activity.isFinishing()) {
            receiver.accept("{\"error\":\"请在前台打开 Addic7ed\"}", "");
            return;
        }
        new AddicLogin(activity, id, receiver);
    }

    static void stop(String id) {
        if (active != null && active.id.equals(id)) active.finish("登录已取消");
    }

    private AddicLogin(Activity activity, String id, AvLogin.PageReceiver receiver) {
        this.id = id;
        this.receiver = receiver;
        dialog = new Dialog(activity, android.R.style.Theme_Material_Light_NoActionBar);
        web = new WebView(activity);
        active = this;
        clearSite();
        web.getSettings().setJavaScriptEnabled(true);
        web.getSettings().setDomStorageEnabled(true);
        web.getSettings().setAllowFileAccess(false);
        web.getSettings().setAllowContentAccess(false);
        web.setWebViewClient(new WebViewClient() {
            @Override public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                return request.isForMainFrame() && !request.getUrl().toString().startsWith(SITE);
            }
            @Override public void onPageStarted(WebView view, String url, android.graphics.Bitmap icon) {
                if (!url.startsWith(SITE)) finish("已停止站外跳转");
            }
            @Override public void onReceivedError(WebView view, WebResourceRequest request, android.webkit.WebResourceError error) {
                if (request.isForMainFrame()) finish("Addic7ed 登录页连接失败，请检查网络");
            }
            @Override public void onPageFinished(WebView view, String url) {
                if (!url.startsWith(SITE) || active != AddicLogin.this) return;
                view.evaluateJavascript("!!document.querySelector('a[href*=\"logout.php\"]')", signed -> {
                    if ("true".equals(signed) && url.equals(view.getUrl())) finish(null);
                });
            }
        });
        LinearLayout box = new LinearLayout(activity);
        box.setOrientation(LinearLayout.VERTICAL);
        Button cancel = new Button(activity);
        cancel.setText("取消登录");
        cancel.setOnClickListener(v -> finish("登录已取消"));
        box.addView(cancel);
        box.addView(web, new LinearLayout.LayoutParams(-1, 0, 1));
        dialog.setContentView(box);
        dialog.setOnCancelListener(d -> finish("登录已取消"));
        dialog.show();
        handler.postDelayed(() -> finish("登录超时"), 295000);
        web.loadUrl(SITE + "login.php");
    }

    private void clearSite() {
        String old = jar.getCookie(SITE);
        if (old == null) return;
        for (String pair : old.split(";")) {
            String expired = pair.split("=", 2)[0].trim() + "=; Max-Age=0; Path=/; Secure";
            jar.setCookie(SITE, expired);
            jar.setCookie(SITE, expired + "; Domain=addic7ed.com");
        }
        jar.flush();
    }

    private void finish(String error) {
        if (active != this) return;
        active = null;
        handler.removeCallbacksAndMessages(null);
        String cookie = error == null ? jar.getCookie(SITE) : "";
        dialog.dismiss();
        web.stopLoading();
        ((LinearLayout)web.getParent()).removeView(web);
        web.destroy();
        clearSite();
        receiver.accept(error == null ? "{\"signed\":true}" : "{\"error\":" + JSONObject.quote(error) + "}", cookie == null ? "" : cookie);
    }
}
