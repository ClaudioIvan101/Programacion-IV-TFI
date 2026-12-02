"""Punto de entrada de las rutas del proyecto Django."""

from django.urls import include, path


handler400 = "ai_gateway.http.errors.bad_request"
handler403 = "ai_gateway.http.errors.forbidden"
handler404 = "ai_gateway.http.errors.not_found"
handler500 = "ai_gateway.http.errors.internal_error"
urlpatterns = [path("", include("ai_gateway.urls"))]
