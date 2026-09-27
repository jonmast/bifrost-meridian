.PHONY: bump-bifrost

# Usage: make bump-bifrost TAG=transports/vX.Y.Z (defaults to the newest stable tag)
bump-bifrost:
	scripts/bump-bifrost.sh $${TAG:-$$(scripts/latest-bifrost-tag.sh)}
