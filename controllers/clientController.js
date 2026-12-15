import { validationResult } from 'express-validator';
import prisma from '../helpers/prisma.js'

import jwt from "jsonwebtoken"
import crypto from "crypto"

import { verifyFirebasePhoneToken, verifyFirebaseToken } from "../middlewares/firebaseAuth.js"
import { 
    parseCookies, 
    generateAccessToken, 
    generateRefreshToken, 
    setRefreshTokenCookie, 
    clearRefreshTokenCookie
} from "../helpers/tokenService.js";

import { createOrFindClientActivationInvitation } from "../helpers/clientActivationInvitation.js";

export async function createClient(req, res) {
    const { name, email, phone, businessId } = req.body

    const errors = validationResult(req);
    if (!errors.isEmpty()) {
        return res.status(400).json({ errors: errors.array() });
    }
    try {
        const business = await prisma.business.findFirst({
            where: { id: businessId, deletedAt: null },
            select: { id: true }
        });

        if (!business) {
            return res.status(404).json({ msg: "Business not found" });
        }

        // we check if the client already exists in the business
        const client = await prisma.client.findUnique({
            where: { phone },
            include: { businesses: true }
        })

        if(client){
            // if the client exists we check if it is already associated with the business
            const existingRelation = client.businesses.find(b => b.businessId === businessId);
            if(existingRelation) {
                if (existingRelation.deletedAt !== null) {
                    // Reactivate the client
                    const reactivatedClient = await prisma.businessClient.update({
                        where: { id: existingRelation.id },
                        data: { deletedAt: null }
                    });
                    return res.status(200).json({ msg: "Client reactivated successfully", client: reactivatedClient });
                } else {
                    return res.status(409).json({ msg: "Client already exists", client });
                }
            }
            // if not we create the relation with the business
            const newBusinessClient = await prisma.businessClient.create({
                data: { clientId: client.id, businessId }
            })
            return res.status(201).json({ msg: "Client linked successfully", client: newBusinessClient})
        }
        // if not we create the client and the relation with the business
        // A business-created CRM record is not yet an authenticated client account.
        // Keep it unconfirmed until the client completes the activation flow.
        const newClient = await prisma.client.create({
            data: {
                name,
                email: null,
                phone,
                isConfirmed: false,
                firebaseUid: null
            }
        })
        const newBusinessClient = await prisma.businessClient.create({
            data: { clientId: newClient.id, businessId }
        })
        return res.status(201).json({ msg: "Client created successfully", client: newBusinessClient})
        
    } catch (error) {
        if (error.code === "P2002") {
            return res.status(409).json({ msg: "Client already exists" })
        }
        return res.status(500).json(error)
    }
}



export async function createClientSelfService(req, res) {
    const { name, phone, businessId, idToken } = req.body;

    const errors = validationResult(req);
    if (!errors.isEmpty()) {
        return res.status(400).json({ errors: errors.array() });
    }

    if (!idToken || !name || !phone || !businessId) {
        return res.status(400).json({
            msg: "Name, phone, businessId and Firebase ID token are required"
        });
    }

    let decodedToken;
    try {
        decodedToken = await verifyFirebaseToken(idToken);
    } catch (error) {
        return res.status(401).json({
            msg: "Invalid Firebase ID token"
        });
    }

    const email = decodedToken.email?.trim().toLowerCase();

    if (!email || decodedToken.email_verified !== true) {
        return res.status(401).json({
            msg: "A verified email is required"
        });
    }

    try {
        const business = await prisma.business.findFirst({
            where: { id: businessId, deletedAt: null },
            select: { id: true }
        });

        if (!business) {
            return res.status(404).json({ msg: "Business not found" });
        }

        const existingByUid = await prisma.client.findUnique({
            where: { firebaseUid: decodedToken.uid }
        });

        if (existingByUid) {
            const existingRelation = await prisma.businessClient.findUnique({
                where: {
                    businessId_clientId: {
                        businessId,
                        clientId: existingByUid.id
                    }
                },
                include: {
                    client: {
                        select: {
                            name: true
                        }
                    }
                }
            });

            if (existingRelation) {
                if (existingRelation.deletedAt) {
                    const reactivated = await prisma.businessClient.update({
                        where: { id: existingRelation.id },
                        data: { deletedAt: null },
                        include: { client: { select: { name: true } } }
                    });
                    const token = generateAccessToken({
                        id: reactivated.id,
                        name: reactivated.client.name,
                        businessId: reactivated.businessId
                    });
                    const refreshToken = generateRefreshToken({ id: reactivated.id, type: "client" });
                    setRefreshTokenCookie(res, refreshToken);
                    return res.status(200).json({
                        msg: "Client reactivated successfully",
                        token,
                        client: {
                            businessClient: reactivated.id,
                            name: reactivated.client.name,
                            businessId: reactivated.businessId
                        }
                    });
                }

                const token = generateAccessToken({
                    id: existingRelation.id,
                    name: existingRelation.client.name,
                    businessId: existingRelation.businessId
                });

                const refreshToken = generateRefreshToken({
                    id: existingRelation.id,
                    type: "client"
                });
                setRefreshTokenCookie(res, refreshToken);

                const clientData = {
                    businessClient: existingRelation.id,
                    name: existingRelation.client.name,
                    businessId: existingRelation.businessId
                };

                return res.status(200).json({
                    token,
                    client: clientData
                });
            }

            const relation = await prisma.businessClient.create({
                data: { clientId: existingByUid.id, businessId },
                include: { client: { select: { name: true } } }
            });
            const token = generateAccessToken({
                id: relation.id,
                name: relation.client.name,
                businessId: relation.businessId
            });
            const refreshToken = generateRefreshToken({ id: relation.id, type: "client" });
            setRefreshTokenCookie(res, refreshToken);

            return res.status(200).json({
                msg: "Client linked successfully",
                token,
                client: {
                    businessClient: relation.id,
                    name: relation.client.name,
                    businessId: relation.businessId
                }
            });
        }

        // Do not link an existing phone-only CRM record based on phone alone.
        // That record must be claimed through its one-time activation link.
        const existingByPhone = await prisma.client.findUnique({
            where: { phone }
        });

        if (existingByPhone) {
            return res.status(409).json({
                msg: "A client with this phone already exists. Ask the business for an account activation link."
            });
        }

        const existingByEmail = await prisma.client.findUnique({
            where: { email }
        });

        if (existingByEmail) {
            return res.status(409).json({
                msg: "This email is already associated with another client"
            });
        }

        const result = await prisma.$transaction(async (tx) => {
            const client = await tx.client.create({
                data: {
                    name,
                    phone,
                    email,
                    firebaseUid: decodedToken.uid,
                    isConfirmed: true
                }
            });

            const businessClient = await tx.businessClient.create({
                data: { clientId: client.id, businessId }
            });

            return { client, businessClient };
        });

        const accessToken = generateAccessToken({
            id: result.businessClient.id,
            name: result.client.name,
            businessId: result.businessClient.businessId
        });

        const refreshToken = generateRefreshToken({
            id: result.businessClient.id,
            type: "client"
        });
        setRefreshTokenCookie(res, refreshToken);

        return res.status(201).json({
            msg: "Client account created successfully",
            token: accessToken,
            client: {
                businessClient: result.businessClient.id,
                name: result.client.name,
                businessId: result.businessClient.businessId
            }
        });
    } catch (error) {
        if (error.code === "P2002") {
            return res.status(409).json({
                msg: "Phone, email or Firebase account is already associated with a client"
            });
        }

        console.error("Error creating self-service client:", error);
        return res.status(500).json({ msg: "Failed to create client account" });
    }
}

export async function createClientActivation(req, res) {
    const { businessClientId } = req.params;
    const businessId = req.user.businessId;

    try {
        const businessClient = await prisma.businessClient.findUnique({
            where: {
                id: businessClientId,
                businessId: businessId
            },
            include: {
                client: true
            }
        });
        const business = await prisma.business.findUnique({
            where: { id: businessId, deletedAt: null }
        });

        if (!businessClient || !business) {
            return res.status(404).json({
                msg: "Client not found for this business"
            });
        }

        if (businessClient.deletedAt) {
            return res.status(403).json({
                msg: "Client is deactivated"
            });
        }

        const activationResult = await createOrFindClientActivationInvitation(
            prisma,
            businessClient
        );

        if (activationResult.kind === "unavailable") {
            return res.status(403).json({ msg: "Client is deactivated" });
        }

        if (activationResult.kind === "activated") {
            return res.status(409).json({
                msg: "Client account is already activated"
            });
        }

        if (activationResult.kind === "unrecoverable") {
            return res.status(200).json({
                msg: "This legacy activation invitation cannot be recovered",
                pending: true,
                recoverable: false,
                expiresAt: activationResult.expiresAt
            });
        }

        const activationUrl = `${business.domain || process.env.FRONTEND_ORIGIN}/activar-cuenta/${activationResult.token}`;

        if (activationResult.kind === "pending") {
            return res.status(200).json({
                msg: "An activation invitation is already pending",
                pending: true,
                activationUrl,
                expiresAt: activationResult.expiresAt
            });
        }

        return res.status(201).json({
            msg: "Activation link created successfully",
            activationUrl,
            expiresAt: activationResult.expiresAt
        });

    } catch (error) {
        console.error("Error creating client activation:", error);

        return res.status(500).json({
            msg: "Failed to create activation link"
        });
    }
}



export async function getClientActivationStatus(req, res) {
    const { activationToken } = req.params;
    if (!activationToken) return res.status(400).json({ status: "INVALID" });

    try {
        const tokenHash = crypto.createHash("sha256").update(activationToken).digest("hex");
        const activation = await prisma.clientActivationToken.findUnique({
            where: { tokenHash },
            select: {
                usedAt: true,
                expiresAt: true,
                clientId: true,
                client: { select: { isConfirmed: true, firebaseUid: true } },
                businessClient: { select: { deletedAt: true, clientId: true } }
            }
        });

        if (!activation) return res.status(200).json({ status: "INVALID" });
        if (!activation.businessClient ||
            activation.businessClient.clientId !== activation.clientId ||
            activation.businessClient.deletedAt) {
            return res.status(200).json({ status: "UNAVAILABLE" });
        }
        if (activation.client.isConfirmed !== false || activation.client.firebaseUid !== null) {
            return res.status(200).json({ status: "ALREADY_ACTIVATED" });
        }
        if (activation.usedAt) return res.status(200).json({ status: "USED" });
        if (activation.expiresAt <= new Date()) return res.status(200).json({ status: "EXPIRED" });
        return res.status(200).json({ status: "ACTIVE" });
    } catch (error) {
        console.error("Error checking client activation status:", error);
        return res.status(500).json({ msg: "Failed to check activation link status" });
    }
}

export async function activateClient(req, res) {
    const { activationToken, idToken } = req.body;

    try {
        if (!activationToken || !idToken) {
            return res.status(400).json({
                msg: "Activation token and Firebase ID token are required"
            });
        }

        // 1. Buscar la invitación mediante el hash del token.
        const tokenHash = crypto
            .createHash("sha256")
            .update(activationToken)
            .digest("hex");

        const activation = await prisma.clientActivationToken.findUnique({
            where: { tokenHash },
            include: {
                client: true,
                businessClient: true
            }
        });

        if (!activation) {
            return res.status(404).json({
                msg: "Invalid activation link"
            });
        }

        if (activation.usedAt) {
            return res.status(409).json({
                code: "ACTIVATION_LINK_ALREADY_USED",
                nextAction: "LOGIN",
                msg: "Activation link has already been used. Sign in with Google to continue."
            });
        }

        if (activation.expiresAt <= new Date()) {
            return res.status(410).json({
                msg: "Activation link has expired"
            });
        }

        const client = activation.client;
        const businessClient = activation.businessClient;

        // 2. Validar que la relación corresponda al cliente.
        if (
            !businessClient ||
            businessClient.clientId !== client.id ||
            businessClient.deletedAt
        ) {
            return res.status(403).json({
                msg: "Business client relationship is unavailable"
            });
        }

        if (client.isConfirmed !== false || client.firebaseUid !== null) {
            return res.status(409).json({
                code: "CLIENT_ALREADY_ACTIVATED",
                nextAction: "LOGIN",
                msg: "Client account is already activated. Sign in with Google to continue."
            });
        }

        // 3. Verificar la identidad con Firebase Admin.
        const decodedToken = await verifyFirebaseToken(idToken);

        if (decodedToken.firebase?.sign_in_provider !== "google.com") {
            return res.status(401).json({
                msg: "Sign in with Google to activate this account"
            });
        }

        const firebaseUid = decodedToken.uid;
        const email = decodedToken.email?.trim().toLowerCase();

        if (!email || decodedToken.email_verified !== true) {
            return res.status(400).json({
                msg: "A verified email is required"
            });
        }

        // 4. Comprobar si la identidad ya pertenece a otro cliente.
        const [existingFirebaseClient, existingEmailClient] =
            await Promise.all([
                prisma.client.findUnique({
                    where: { firebaseUid }
                }),
                prisma.client.findUnique({
                    where: { email }
                })
            ]);

        if (
            existingFirebaseClient &&
            existingFirebaseClient.id !== client.id
        ) {
            return res.status(409).json({
                msg: "This Google account is already linked to another client"
            });
        }

        if (
            existingEmailClient &&
            existingEmailClient.id !== client.id
        ) {
            return res.status(409).json({
                msg: "This email is already linked to another client"
            });
        }

        // 5. Vincular la cuenta y consumir la invitación atómicamente.
        const updatedClient = await prisma.$transaction(async (tx) => {
            // Reclamar la invitación solo si sigue vigente y sin usar.
            const claimedToken = await tx.clientActivationToken.updateMany({
                where: {
                    id: activation.id,
                    usedAt: null,
                    expiresAt: {
                        gt: new Date()
                    }
                },
                data: {
                    usedAt: new Date(),
                    encryptedToken: null
                }
            });

            if (claimedToken.count !== 1) {
                throw new Error("ACTIVATION_TOKEN_UNAVAILABLE");
            }

            // Evitar vincular el UID a un cliente que ya fue activado.
            const updated = await tx.client.updateMany({
                where: {
                    id: activation.clientId,
                    firebaseUid: null,
                    isConfirmed: false
                },
                data: {
                    firebaseUid,
                    email,
                    isConfirmed: true
                }
            });

            if (updated.count !== 1) {
                throw new Error("CLIENT_ALREADY_ACTIVATED");
            }

            return await tx.client.findUniqueOrThrow({
                where: {
                    id: activation.clientId
                }
            });
        });

        // 6. Generar la sesión para el negocio de la invitación.
        const token = generateAccessToken({
            id: businessClient.id,
            name: updatedClient.name,
            businessId: businessClient.businessId
        });

        const refreshToken = generateRefreshToken({
            id: businessClient.id,
            type: "client"
        });

        setRefreshTokenCookie(res, refreshToken);

        // 7. Responder con los datos que necesita el frontend.
        const clientData = {
            businessClient: businessClient.id,
            name: updatedClient.name,
            businessId: businessClient.businessId
        };

        return res.status(200).json({
            msg: "Client account activated successfully",
            token,
            client: clientData
        });

    } catch (error) {
        if (error.message === "ACTIVATION_TOKEN_UNAVAILABLE") {
            return res.status(409).json({
                code: "ACTIVATION_LINK_UNAVAILABLE",
                msg: "Activation link has expired or is no longer available. Request a new invitation if your account has not been activated."
            });
        }

        if (error.message === "CLIENT_ALREADY_ACTIVATED") {
            return res.status(409).json({
                code: "CLIENT_ALREADY_ACTIVATED",
                nextAction: "LOGIN",
                msg: "Client account has already been activated. Sign in with Google to continue."
            });
        }

        if (error.code === "P2002") {
            return res.status(409).json({
                msg: "This Google account or email is already linked to another client"
            });
        }

        console.error("Error activating client:", error);

        return res.status(500).json({
            msg: "Failed to activate client account"
        });
    }
}


export async function confirmClient(req, res) {
    const { phone, idToken, businessId } = req.body;

    try {
        const client = await prisma.client.findUnique({ where: { phone } });

        if (!client) {
            return res.status(404).json({ msg: "Client not found" });
        }

        if (client.isConfirmed !== false || client.firebaseUid !== null) {
            return res.status(409).json({ msg: "Client account is already confirmed" });
        }

        const decodedToken = await verifyFirebasePhoneToken(idToken);
        if (decodedToken.phone_number !== phone) {
            return res.status(400).json({ msg: "Phone number does not match verified token" });
        }

        const businessClient = await prisma.businessClient.findUnique({ 
            where: { 
                businessId_clientId: {
                    clientId: client.id,
                    businessId: businessId
                }
            },
            include: {
                client: true
            }
        });

        if (!businessClient) {
            return res.status(404).json({ msg: "Business client relation not found" });
        }

        const confirmed = await prisma.client.updateMany({
            where: {
                id: client.id,
                isConfirmed: false,
                firebaseUid: null
            },
            data: {
                isConfirmed: true,
                firebaseUid: decodedToken.uid
            }
        });

        if (confirmed.count !== 1) {
            return res.status(409).json({ msg: "Client account is already confirmed" });
        }

        const token = generateAccessToken({
            id: businessClient.id,
            name: client.name,
            businessId: businessClient.businessId
        });

        const refreshToken = generateRefreshToken({ id: businessClient.id, type: 'client' });
        setRefreshTokenCookie(res, refreshToken);

        const clientData = {
            businessClient: businessClient.id,
            name: businessClient.client.name, 
            businessId: businessClient.businessId
        };

        return res.status(200).json({ msg: "Phone confirmed successfully", token, client: clientData });
    } catch (error) {
        return res.status(400).json({ msg: error.message || "Firebase phone confirmation failed" });
    }
}

/*
export async function loginClient(req, res) {
    const { idToken, businessId } = req.body;

    try {
        if (!idToken) {
            return res.status(400).json({
                msg: "Firebase ID token is required"
            });
        }

        const decodedToken = await verifyFirebasePhoneToken(idToken);
        const phone = decodedToken.phone_number;
        const firebaseUid = decodedToken.uid;

        const client = await prisma.client.findUnique({
            where: { phone }
        });

        if (!client) {
            return res.status(404).json({
                msg: "Client not found"
            });
        }

        if (!client.firebaseUid) {
            await prisma.client.update({
                where: { id: client.id },
                data: {
                    firebaseUid,
                    isConfirmed: true
                }
            });
        } else if (client.firebaseUid !== firebaseUid) {
            return res.status(401).json({
                msg: "Invalid Firebase account"
            });
        }

        const businessClient = await prisma.businessClient.findUnique({
            where: {
                businessId_clientId: {
                    businessId,
                    clientId: client.id
                }
            },
            include: {
                client: {
                    select: {
                        name: true
                    }
                }
            }
        });

        if (!businessClient) {
            return res.status(404).json({
                msg: "Client not found for this business"
            });
        }

        if (businessClient.deletedAt) {
            return res.status(403).json({
                msg: "Client account is deactivated"
            });
        }

        const token = generateAccessToken({
            id: businessClient.id,
            name: businessClient.client.name,
            businessId: businessClient.businessId
        });

        const refreshToken = generateRefreshToken({ id: businessClient.id, type: 'client' });
        setRefreshTokenCookie(res, refreshToken);

        const clientData = {
            businessClient: businessClient.id,
            name: businessClient.client.name,
            businessId: businessClient.businessId
        };

        return res.status(200).json({
            token,
            client: clientData
        });

    } catch (error) {
        return res.status(401).json({
            msg: error.message || "Firebase authentication failed"
        });
    }
}
*/

export async function loginClient(req, res) {
    const { idToken, businessId } = req.body;

    if (!idToken) {
        return res.status(400).json({
            msg: "Firebase ID token is required"
        });
    }

    if (!businessId) {
        return res.status(400).json({
            msg: "Business ID is required"
        });
    }

    let decodedToken;
    try {
        decodedToken = await verifyFirebaseToken(idToken);
    } catch (error) {
        return res.status(401).json({
            msg: error.message || "Google authentication failed"
        });
    }

    if (decodedToken.firebase?.sign_in_provider !== "google.com") {
        return res.status(401).json({
            msg: "Sign in with Google is required"
        });
    }

    if (!decodedToken.email || decodedToken.email_verified !== true) {
        return res.status(401).json({
            msg: "A verified Google email is required"
        });
    }

    try {
        const business = await prisma.business.findFirst({
            where: { id: businessId, deletedAt: null },
            select: { id: true }
        });

        if (!business) {
            return res.status(404).json({ msg: "Business not found" });
        }

        const client = await prisma.client.findUnique({
            where: { firebaseUid: decodedToken.uid }
        });

        if (!client) {
            return res.status(404).json({
                code: "GOOGLE_ACCOUNT_NOT_LINKED",
                msg: "Google account is not linked to a client"
            });
        }

        let businessClient = await prisma.businessClient.findUnique({
            where: {
                businessId_clientId: {
                    businessId,
                    clientId: client.id
                }
            },
            include: {
                client: {
                    select: {
                        name: true
                    }
                }
            }
        });

        if (!businessClient) {
            businessClient = await prisma.businessClient.create({
                data: {
                    clientId: client.id,
                    businessId
                },
                include: {
                    client: {
                        select: {
                            name: true
                        }
                    }
                }
            });
        }

        if (businessClient.deletedAt) {
            return res.status(403).json({
                msg: "Client account is deactivated"
            });
        }

        const token = generateAccessToken({
            id: businessClient.id,
            name: businessClient.client.name,
            businessId: businessClient.businessId
        });

        const refreshToken = generateRefreshToken({
            id: businessClient.id,
            type: "client"
        });
        setRefreshTokenCookie(res, refreshToken);

        const clientData = {
            businessClient: businessClient.id,
            name: businessClient.client.name,
            businessId: businessClient.businessId
        };

        return res.status(200).json({
            token,
            client: clientData
        });
    } catch (error) {
        console.error("Error logging in client:", error);
        return res.status(500).json({
            msg: "Failed to log in client"
        });
    }
}

export async function refreshTokenClient(req, res) {
    const cookies = parseCookies(req);
    const refreshToken = cookies.refreshToken;

    if (!refreshToken) {
        return res.status(401).json({ msg: "No refresh token provided" });
    }

    try {
        const decoded = jwt.verify(refreshToken, process.env.SECRET_KEY);

        if (decoded.type !== 'client') {
             return res.status(403).json({ msg: "Invalid token type" });
        }

        const businessClient = await prisma.businessClient.findUnique({
            where: { id: decoded.id, deletedAt: null },
            include: { client: { select: { name: true } } }
        });

        if (!businessClient) {
            clearRefreshTokenCookie(res);
            return res.status(403).json({ msg: "Client not found or deleted" });
        }

        const newAccessToken = generateAccessToken({
            id: businessClient.id,
            name: businessClient.client.name,
            businessId: businessClient.businessId
        });

        const newRefreshToken = generateRefreshToken({ id: businessClient.id, type: 'client' });

        setRefreshTokenCookie(res, newRefreshToken);

        return res.status(200).json({ token: newAccessToken });
    } catch (error) {
        clearRefreshTokenCookie(res);
        return res.status(401).json({ msg: "Invalid or expired refresh token" });
    }
}

export function logoutClient(req, res) {
    clearRefreshTokenCookie(res);
    return res.status(200).json({ msg: "Logged out successfully" });
}

export async function getClients(req, res) {
    const { businessId } = req.user
    try {
        const clients = await prisma.businessClient.findMany({
            where: {
                businessId, 
                deletedAt: null
            },
            include: {
                client: true
            },
            orderBy: { createdAt: 'asc' }
        })
        return res.status(200).json({clients})
    } catch (error) {
        if (error.code === "P2005") {
            return res.status(409).json({ msg: "Business doesnt exists" })
        }
        return res.status(500).json(error)
    }

}

export async function getClientParams(req, res) {
    const searchParams = req.query

    const page = Number(searchParams.page) || 1
    const limit = Number(searchParams.limit) || 20
    const search = searchParams.search || ""
    const date = searchParams.date || null

    const { businessId } = req.user
    
    const where = {
        businessId,
        deletedAt: null,
        client: {
                OR:[
                {   name: {
                        contains: search,
                        mode: "insensitive"
                    }
                },
                {
                    phone: {
                        contains: search,
                        mode: "insensitive"
                    }
                },
                {
                    email: {
                        contains: search,
                        mode: "insensitive"
                    }
                }
            ]
            }
    }

    try {
        const [clients, total] = await Promise.all([
            prisma.businessClient.findMany({
                where,
                include: {
                    client: true
                },
                orderBy: { createdAt: "asc" },
                skip: (page - 1) * limit,
                take: limit
            }),

            prisma.businessClient.count({ where })
        ])
        const totalPages = Math.ceil(total / limit)
        return res.status(200).json({clients, total, totalPages, currentPage: page})
    } catch (error) {
            return res.status(500).json({
            message: error.message,
            meta: error.meta,
            stack: error.stack
        })
    }
    
}

export async function getClientById(req, res) {
    const { id } = req.query
    try {
        const client = await prisma.businessClient.findUnique({
            where: {
                id, 
                deletedAt: null
            },
            include: {
                client: true,
                notes: true,
                appointments: true
            }
        })
        return res.status(200).json({client})
    } catch (error) {
        if (error.code === "P2005") {
            return res.status(409).json({ msg: "Business doesnt exists" })
        }
        return res.status(500).json(error)
    }
}

export async function updateClient(req, res){
    const { id, name, phone, email } = req.body

    const errors = validationResult(req);
    if (!errors.isEmpty()) {
        return res.status(400).json({ errors: errors.array() });
    }
    
    try {
        await prisma.client.update({
            where: {id},
            data: {
                name,
                phone,
                email
            }
        })
        res.status(201).json({ msg: "Client updated successfully" })
    } catch (error) {
        if (error.code === "P2005") {
            return res.status(409).json({ msg: "Client doesnt exists" })
        }
        return res.status(500).json(error)
    }
}

export async function deleteClient(req, res) {
    const { id } = req.body
    try {
        const clients = await prisma.businessClient.update({
            where: {
                id,
                deletedAt: null
            },
            data: {
                deletedAt: new Date()
            }
        })
        return res.status(200).json({clients})
    } catch (error) {
        if (error.code === "P2005") {
            return res.status(409).json({ msg: "Client doesnt exists" })
        }
        return res.status(500).json(error)
    }
}
