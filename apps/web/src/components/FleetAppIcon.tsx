// The production icon, as GitHub shows the Fleet ADE app, whatever this build's channel.
import appIconUrl from "../../../../assets/prod/fleet-web-apple-touch-180.png";

export function FleetAppIcon(props: { readonly className?: string }) {
  return <img src={appIconUrl} alt="" className={props.className} />;
}
