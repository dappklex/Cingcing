// Check the mutable claim on a marker already matched to its original selection.
export function isPickerEffectClaimCurrent(marker, kind, generation) {
  return (
    marker?.[kind] === "sending" &&
    marker[`${kind}Generation`] === generation &&
    (kind !== "notice" ||
      (marker.card === "sent" && marker.cardGeneration === generation))
  );
}
