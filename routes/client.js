import express from "express";
const router = express.Router();
import { body } from "express-validator";
import {
    createClient,
    getClients,
    getClientById,
    deleteClient,
    createClientSelfService,
    confirmClient,
    loginClient,
    refreshTokenClient,
    logoutClient,
    updateClient,
    getClientParams,
    createClientActivation,
    activateClient,
    getClientActivationStatus
} from "../controllers/clientController.js"

import { deepClean } from "../middlewares/deepClean.js";
import { auth } from "../middlewares/auth.js"

const clientValidation = [
    body('name').notEmpty().withMessage('The name is required'),
    body('phone')
    .notEmpty().withMessage('The phone number is required')
    .isMobilePhone().withMessage('The phone number is not valid'),
]

router.post('/create', clientValidation, deepClean, createClient)
router.post('/self-create', createClientSelfService)

router.post(
    "/:businessClientId/activation",
    auth,
    createClientActivation
);
router.get('/activation/:activationToken/status', getClientActivationStatus)
router.post('/activation', activateClient)

router.post('/login',loginClient)
router.post('/refresh', refreshTokenClient)
router.post('/logout', logoutClient)

router.get('/get-clients', auth, getClients)
router.get('/get-client-by-id', auth, getClientById)
router.get('/get-client-by-params', auth, getClientParams)

router.put('/update-client', clientValidation,
    [ body('id').notEmpty().withMessage('The ID is required') ],
     auth, updateClient)

router.delete('/delete-client', auth, deleteClient)

export default router;
