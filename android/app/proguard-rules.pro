-keep class com.holyclash.dashboard.MainActivity$AndroidBridge { *; }
-keepclassmembers class com.holyclash.dashboard.MainActivity$AndroidBridge {
    @android.webkit.JavascriptInterface <methods>;
}
-dontwarn okhttp3.**
-dontwarn okio.**
