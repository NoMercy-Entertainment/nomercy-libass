// A tiny picture size makes libass scale each letter by hundreds: gigabytes for one frame.
// Zero reads as "not given", so libass fills in its own default.
const tinyPlayRes =
	/(?<key>(?:^|[\n\r])[\t \uFEFF]*PlayRes[XY]:[\t\v\f ]*)(?!\+?0*[1-9]\d{2,5}(?!\d))[^\t\n\v\f\r ]+/gu;

export function withoutTinyPlayRes(script: string): string {
	return script.replace(tinyPlayRes, '$<key>0');
}
