"""Wake word verification through Home Assistant's voice support (2026.12+).

Home Assistant 2026.12 added the "Next-generation voice" preview: a Voice
Support app that second-guesses a satellite's wake word and decides when the
person has finished speaking. A satellite opts into the wake word check by
starting its speech-to-text run with the audio that contained the wake word
(the "pre-roll") and its length, `wake_word_audio_ms`, the way the Home
Assistant Voice firmware does.

The card always asks; this module answers whether the pre-roll is wanted for
this run. It is only wanted when every piece is there: a Home Assistant whose
satellite entity takes `wake_word_audio_ms`, the voice support integration,
the preview turned on, and an app that can verify this wake word. Otherwise
the card sends nothing extra and the run is exactly what it was before.
"""

from __future__ import annotations

import inspect
import logging

from homeassistant.core import HomeAssistant

_LOGGER = logging.getLogger(__name__)

_accepts_wake_word_audio: bool | None = None


def _entity_accepts_wake_word_audio() -> bool:
    """Whether this Home Assistant's satellite entity takes wake_word_audio_ms."""
    global _accepts_wake_word_audio  # noqa: PLW0603
    if _accepts_wake_word_audio is None:
        try:
            from homeassistant.components.assist_satellite import (  # noqa: PLC0415
                AssistSatelliteEntity,
            )

            params = inspect.signature(
                AssistSatelliteEntity.async_accept_pipeline_from_satellite
            ).parameters
            _accepts_wake_word_audio = "wake_word_audio_ms" in params
        except (ImportError, AttributeError, TypeError, ValueError):
            _accepts_wake_word_audio = False
    return _accepts_wake_word_audio


def wake_word_audio_wanted(hass: HomeAssistant, wake_word_phrase: str | None) -> bool:
    """Whether to ask the card for the audio that contained the wake word."""
    if not wake_word_phrase or not _entity_accepts_wake_word_audio():
        return False
    try:
        from homeassistant.components import voice_support  # noqa: PLC0415
    except ImportError:
        return False
    verifies = getattr(voice_support, "async_verifies_wake_word", None)
    if verifies is None:
        return False
    try:
        return bool(verifies(hass, wake_word_phrase))
    except Exception:  # noqa: BLE001 - a preview feature must never break a run
        _LOGGER.debug("Wake word verification check failed", exc_info=True)
        return False
