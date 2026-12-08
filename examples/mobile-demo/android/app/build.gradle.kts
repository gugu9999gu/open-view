plugins {
    id("com.android.application")
}

android {
    namespace = "com.example.ovdemo"
    defaultConfig {
        applicationId = "com.example.ovdemo"
    }
    buildFeatures {
        compose = true
    }
    signingConfigs {
        create("release") {
            storePassword = "dummy-store-password"
        }
    }
}
